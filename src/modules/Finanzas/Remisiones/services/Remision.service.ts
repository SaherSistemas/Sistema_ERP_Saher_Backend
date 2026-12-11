import { Op, QueryTypes, Transaction } from 'sequelize';
import ListaPrecio from '../../../Comercial/Precios/model/Lista_Precio';
import DetalleListaPrecio from '../../../Comercial/Precios/model/Detalle_Lista_Precio';
import { dbLocal } from '../../../../config/db';
import { ICreateRemision } from '../interface/Remision.interface';
import { RemisionRepository } from '../repositories/Remision.repository';
import { Detalle_RemisionRepository } from '../repositories/Detalle_Remision.repository';
import { CxCRepository } from '../../Cuentas_Por_Cobrar/repositories/CxC.repository';
import { generarRemisionPDFBuffer } from '../helpers/remision.pdf';
import Facturas from '../../../Facturas/model/Facturas.model';
import Pedido_Almacen from '../../../Almacen/Pedido/model/Pedido_Almacen';


// ── Cambiar los precios de una remisión a los de otra lista (remisión + deuda) ─────────────────────────────
// Solo remisiones sin factura, pendientes y sin ningún pago: así la deuda se puede corregir sin dejar pagos descuadrados.
// Las líneas que eran oferta en el pedido conservan su precio, y las que no tienen precio en la lista quedan como estaban.
async function calcularCambioListaRemision(id_remision: string, id_lista_precio: string, t?: Transaction) {
    const [rem] = await dbLocal.query<any>(`
        SELECT r.id_remision, r.folio_remision, r.id_factura, r.id_pedido_alm, r.estatus_remision, r.notas,
               r.subtotal_remision, r.iva_remision, r.total_remision,
               (SELECT COUNT(*) FROM cuenta_por_cobrar x WHERE x.id_remision = r.id_remision) AS n_cxc,
               (SELECT COALESCE(SUM(x.monto_pagado), 0) FROM cuenta_por_cobrar x WHERE x.id_remision = r.id_remision) AS pagado,
               (SELECT COUNT(*) FROM pago_cxc pc JOIN cuenta_por_cobrar x ON x.id_cxc = pc.id_cxc WHERE x.id_remision = r.id_remision) AS n_pagos
        FROM remision r WHERE r.id_remision = :id ${t ? 'FOR UPDATE OF r' : ''}`,
        { replacements: { id: id_remision }, type: QueryTypes.SELECT, transaction: t });
    if (!rem) throw { status: 404, message: 'Remisión no encontrada.' };
    if (rem.id_factura) throw { status: 409, message: 'Esta remisión ya tiene una factura: el precio no se puede cambiar aquí.' };
    if (String(rem.estatus_remision) !== 'PEN') throw { status: 409, message: 'Solo se puede cambiar el precio de una remisión pendiente de pago.' };
    if (Number(rem.n_cxc) !== 1) throw { status: 409, message: 'La remisión no tiene una sola cuenta por cobrar: no se puede cambiar automáticamente.' };
    if (Number(rem.pagado) > 0 || Number(rem.n_pagos) > 0) throw { status: 409, message: 'La remisión ya tiene pagos aplicados: no se puede cambiar el precio.' };

    const lista = await ListaPrecio.findByPk(id_lista_precio, { attributes: ['id_lista_precio', 'nombre_lista_precio'] }) as any;
    if (!lista) throw { status: 404, message: 'Lista de precios no encontrada.' };

    const detalles = await dbLocal.query<any>(`
        SELECT d.id_detalle_remision, d.id_articulo, d.descripcion_articulo, d.cantidad, d.precio_unitario, d.tasa_iva
        FROM detalle_remision d WHERE d.id_remision = :id ORDER BY d."createdAt"`,
        { replacements: { id: id_remision }, type: QueryTypes.SELECT, transaction: t });

    const ofertas = new Set<string>();
    if (rem.id_pedido_alm) {
        const of = await dbLocal.query<any>(
            `SELECT DISTINCT id_articulo FROM detalle_pedido_almacen WHERE id_pedido_almacen = :p AND es_oferta = true`,
            { replacements: { p: rem.id_pedido_alm }, type: QueryTypes.SELECT, transaction: t });
        for (const o of of) ofertas.add(o.id_articulo);
    }

    const ids = detalles.map((d: any) => d.id_articulo).filter(Boolean);
    const precios = ids.length ? await DetalleListaPrecio.findAll({
        where: { id_lista_precio, id_artic: { [Op.in]: ids } }, attributes: ['id_artic', 'precios'], raw: true, transaction: t,
    }) as any[] : [];
    const mapa = new Map<string, number>(precios.filter(p => Number(p.precios) >= 0.01).map(p => [p.id_artic, Number(p.precios)] as [string, number]));

    const r2 = (n: number) => +n.toFixed(2);
    const lineas = detalles.map((d: any) => {
        const cantidad = Number(d.cantidad), anterior = Number(d.precio_unitario), tasa = Number(d.tasa_iva);
        let estado: 'CAMBIA' | 'IGUAL' | 'OFERTA' | 'SIN_PRECIO';
        let precio_nuevo = anterior;
        if (d.id_articulo && ofertas.has(d.id_articulo)) estado = 'OFERTA';
        else if (!d.id_articulo || !mapa.has(d.id_articulo)) estado = 'SIN_PRECIO';
        else { precio_nuevo = mapa.get(d.id_articulo)!; estado = Math.abs(precio_nuevo - anterior) < 0.005 ? 'IGUAL' : 'CAMBIA'; }
        const subtotal = r2(cantidad * precio_nuevo);
        return {
            id_detalle_remision: d.id_detalle_remision as string, id_articulo: d.id_articulo as string | null,
            descripcion: String(d.descripcion_articulo ?? '').trim(), cantidad, precio_anterior: anterior, precio_nuevo, estado,
            subtotal, importe_iva: r2(subtotal * tasa),
        };
    });
    const subtotal = r2(lineas.reduce((n, l) => n + l.subtotal, 0));
    const iva = r2(lineas.reduce((n, l) => n + l.importe_iva, 0));
    return {
        rem, lista: lista.nombre_lista_precio as string, lineas,
        totales: { anterior: Number(rem.total_remision), nuevo: r2(subtotal + iva), subtotal, iva },
    };
}

export const RemisionService = {

    // Solo calcula: no modifica nada
    previsualizarCambioLista: async (id_remision: string, id_lista_precio: string) => {
        const r = await calcularCambioListaRemision(id_remision, id_lista_precio);
        return { folio: r.rem.folio_remision, lista: r.lista, lineas: r.lineas, totales: r.totales };
    },

    // Cambia los precios de la remisión, su total y la deuda (CxC) a los de la lista elegida; también los del pedido de origen
    aplicarCambioLista: async (id_remision: string, id_lista_precio: string, usuario: string) => {
        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        try {
            const r = await calcularCambioListaRemision(id_remision, id_lista_precio, t);
            const cambios = r.lineas.filter(l => l.estado === 'CAMBIA');
            if (!cambios.length) throw { status: 409, message: 'Ninguna línea cambia de precio con esa lista.' };

            for (const l of r.lineas.filter(x => x.estado === 'CAMBIA')) {
                await dbLocal.query(
                    `UPDATE detalle_remision SET precio_unitario = :p, subtotal = :s, importe_iva = :i, "updatedAt" = NOW() WHERE id_detalle_remision = :id`,
                    { replacements: { p: l.precio_nuevo, s: l.subtotal, i: l.importe_iva, id: l.id_detalle_remision }, transaction: t });
                if (r.rem.id_pedido_alm && l.id_articulo) {
                    await dbLocal.query(
                        `UPDATE detalle_pedido_almacen SET precio_venta = :p
                         WHERE id_pedido_almacen = :ped AND id_articulo = :art AND es_oferta = false`,
                        { replacements: { p: l.precio_nuevo, ped: r.rem.id_pedido_alm, art: l.id_articulo }, transaction: t });
                }
            }
            const nota = `Precios cambiados a la lista "${r.lista}" por ${usuario || 'admin'} el ${new Date().toLocaleString('es-MX')}: total ${r.totales.anterior.toFixed(2)} → ${r.totales.nuevo.toFixed(2)}.`;
            await dbLocal.query(
                `UPDATE remision SET subtotal_remision = :s, iva_remision = :i, total_remision = :t, notas = CASE WHEN notas IS NULL OR notas = '' THEN :n ELSE notas || E'\n' || :n END, "updatedAt" = NOW()
                 WHERE id_remision = :id`,
                { replacements: { s: r.totales.subtotal, i: r.totales.iva, t: r.totales.nuevo, n: nota, id: id_remision }, transaction: t });
            await dbLocal.query(
                `UPDATE cuenta_por_cobrar SET monto_total = :t, saldo_pendiente = :t, "updatedAt" = NOW() WHERE id_remision = :id`,
                { replacements: { t: r.totales.nuevo, id: id_remision }, transaction: t });
            await t.commit();
            console.warn(`[Remisión ${r.rem.folio_remision}] ${nota}`);
            return {
                folio: r.rem.folio_remision, lista: r.lista, actualizadas: cambios.length,
                sin_precio: r.lineas.filter(l => l.estado === 'SIN_PRECIO').map(l => l.descripcion),
                ofertas_omitidas: r.lineas.filter(l => l.estado === 'OFERTA').map(l => l.descripcion),
                total_anterior: r.totales.anterior, total_nuevo: r.totales.nuevo,
            };
        } catch (err) {
            await t.rollback();
            throw err;
        }
    },

    getAll: async () => {
        return await RemisionRepository.getAll();
    },

    getByCliente: async (id_cliente_alm: string) => {
        return await RemisionRepository.getByCliente(id_cliente_alm);
    },

    getByIdConDetalles: async (id_remision: string) => {
        const remision = await RemisionRepository.getByIdConDetalles(id_remision);
        if (!remision) throw new Error('Remisión no encontrada');
        return remision;
    },

    // Con id_lista_precio, el PDF sale con los precios de esa lista (misma remisión, mismo formato).
    // Es solo una vista: no cambia la remisión ni su CxC (sale con el folio de la remisión, sin marca de agua).
    generarPdf: async (id_remision: string, id_lista_precio?: string): Promise<Buffer> => {
        const datos = await RemisionRepository.getDatosParaPDF(id_remision);
        if (!datos) throw new Error('Remisión no encontrada');
        if (!id_lista_precio) return generarRemisionPDFBuffer(datos);

        const lista = await ListaPrecio.findByPk(id_lista_precio, { attributes: ['id_lista_precio'] });
        if (!lista) throw new Error('Lista de precios no encontrada');

        const ids = datos.detalles.map(d => d.id_articulo).filter((x): x is string => !!x);
        const filas = ids.length
            ? await DetalleListaPrecio.findAll({
                where: { id_lista_precio, id_artic: { [Op.in]: ids } },
                attributes: ['id_artic', 'precios'],
                raw: true,
            }) as any[]
            : [];
        const mapa = new Map<string, number>(
            filas.filter(f => Number(f.precios) >= 0.01).map(f => [f.id_artic, Number(f.precios)] as [string, number]),
        );

        const detalles = datos.detalles.map(d => {
            const precio = d.id_articulo ? mapa.get(d.id_articulo) : undefined;
            if (precio === undefined) return d; // sin precio en esa lista: queda el de la remisión
            const subtotal = +(d.cantidad * precio).toFixed(2);
            return { ...d, precio_unitario: precio, subtotal, importe_iva: +(subtotal * d.tasa_iva).toFixed(2) };
        });
        const subtotal_remision = +detalles.reduce((s, d) => s + d.subtotal, 0).toFixed(2);
        const iva_remision      = +detalles.reduce((s, d) => s + d.importe_iva, 0).toFixed(2);

        return generarRemisionPDFBuffer({
            ...datos,
            detalles,
            subtotal_remision,
            iva_remision,
            total_remision: +(subtotal_remision + iva_remision).toFixed(2),
        });
    },

    // PDF borrador de la remisión de un pedido ya checado y todavía sin facturar.
    // No guarda nada: sin folio, sin remisión y sin CxC.
    vistaPreviaDesdePedido: async (id_pedido_alm: string): Promise<Buffer> => {
        const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, {
            attributes: ['id_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm'],
        });
        if (!pedido) throw new Error('Pedido no encontrado');
        if (pedido.status_pedido_alm === 'FA' || pedido.fecha_facturado_pedido_alm) {
            throw new Error('Este pedido ya fue facturado: consulta su remisión real en el módulo de Remisiones.');
        }

        const datos = await RemisionRepository.getDatosVistaPreviaPedido(id_pedido_alm);
        if (!datos) throw new Error('Pedido no encontrado');
        if (!datos.detalles.length) throw new Error('El pedido aún no tiene piezas checadas.');
        return generarRemisionPDFBuffer(datos);
    },

    // Crea remisión directamente desde un pedido, sin necesitar factura CFDI
    crearDesdePedido: async (id_pedido_alm: string, dias_credito_override?: number): Promise<{ remision: any; pdf: Buffer }> => {
        const cab = await RemisionRepository.getCabeceraPedido(id_pedido_alm);
        if (!cab) throw new Error('Pedido no encontrado');

        const conceptos = await RemisionRepository.getConceptosDesdePedido(id_pedido_alm);
        if (!conceptos.length) throw new Error('El pedido no tiene artículos');

        const dias_credito = dias_credito_override ?? cab.dias_credito;
        const subtotal_remision = conceptos.reduce((s, c) => s + c.subtotal, 0);
        const iva_remision      = conceptos.reduce((s, c) => s + c.importe_iva, 0);
        const total_remision    = +(subtotal_remision + iva_remision).toFixed(2);

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        let remision: any;
        try {
            const folio = await RemisionRepository.getUltimoFolio(t);
            remision = await RemisionRepository.create(
                {
                    id_factura:        null,
                    id_pedido_alm:     cab.id_pedido_alm,
                    id_cliente_alm:    cab.id_cliente_alm,
                    id_agente:         cab.id_agente,
                    dias_credito,
                    subtotal_remision,
                    iva_remision,
                    total_remision,
                    notas:             null,
                },
                folio,
                t,
            );
            await Detalle_RemisionRepository.createMultiple(remision.id_remision, conceptos, t);
            await CxCRepository.create({
                id_factura:        null,
                id_remision:       remision.id_remision,
                id_cliente_alm:    cab.id_cliente_alm,
                monto_total:       total_remision,
                fecha_vencimiento: (() => { const d = new Date(); d.setDate(d.getDate() + dias_credito); return d; })(),
                dias_credito,
            }, t);
            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        const pdf = await generarRemisionPDFBuffer(await RemisionRepository.getDatosParaPDF(remision.id_remision) as any);
        return { remision, pdf };
    },

    // El frontend solo manda id_factura + dias_credito + detalles
    // El service resuelve cliente y agente desde el Pedido automáticamente
    create: async (data: ICreateRemision) => {
        const t = await dbLocal.transaction({
            isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED,
        });

        try {
            // 1) Obtener la factura para llegar al pedido
            const factura = await Facturas.findByPk(data.id_factura, {
                include: [{ model: Pedido_Almacen, as: 'pedido' }]
            });
            if (!factura) throw new Error('Factura no encontrada');

            const pedido = (factura as any).pedido as Pedido_Almacen;
            if (!pedido) throw new Error('El pedido asociado a la factura no fue encontrado');

            // 2) Del pedido sacamos el cliente real y el agente
            const id_cliente_alm = pedido.id_cliente_pedido_alm;
            const id_agente = pedido.id_agente_pedido_alm;
            const id_pedido_alm = pedido.id_pedido_alm;

            // 3) Calcular totales desde los detalles
            const subtotal_remision = data.detalles.reduce((acc, d) => acc + d.subtotal, 0);
            const iva_remision = data.detalles.reduce((acc, d) => acc + d.importe_iva, 0);
            const total_remision = subtotal_remision + iva_remision;

            // 4) Folio consecutivo
            const folio = await RemisionRepository.getUltimoFolio(t);

            // 5) Crear remisión
            const remision = await RemisionRepository.create(
                {
                    id_factura: data.id_factura,
                    id_pedido_alm,
                    id_cliente_alm,
                    id_agente,
                    dias_credito: data.dias_credito,
                    subtotal_remision,
                    iva_remision,
                    total_remision,
                    notas: data.notas,
                },
                folio,
                t
            );

            // 6) Crear detalles
            await Detalle_RemisionRepository.createMultiple(remision.id_remision, data.detalles, t);

            // 7) Crear CxC automáticamente con el cliente real del pedido
            await CxCRepository.create({
                id_remision: remision.id_remision,
                id_cliente_alm,
                monto_total: total_remision,
                fecha_vencimiento: remision.fecha_vencimiento,
                dias_credito: data.dias_credito,
            }, t);

            await t.commit();
            return remision;
        } catch (error) {
            await t.rollback();
            throw error;
        }
    },
};
