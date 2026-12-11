import { v4 as uuidv4 } from 'uuid';
import { fn, col, Op, Transaction, QueryTypes } from 'sequelize';
import { dbLocal } from '../../../../config/db';
import Cuenta_Por_Cobrar from '../model/Cuenta_Por_Cobrar.model';
import Cliente_Almacen from '../../../../models/Clientes/Cliente_Almacen/Cliente_Almacen';
import Remision from '../../Remisiones/model/Remision.model';
import Facturas from '../../../Facturas/model/Facturas.model';

interface ICreateCxC {
    id_cliente_alm: string;
    monto_total: number;
    fecha_vencimiento: Date;
    dias_credito: number;
    id_factura?: string;     // flujo normal
    id_remision?: string;    // flujo Público General
}

export const CxCRepository = {

    getAll: async (filtros?: {
        estatus?: string;
        fecha_inicio?: string;
        fecha_fin?: string;
        cliente?: string;
        id_cliente_alm?: string;
        agente?: string;
        page?: number;
        limit?: number;
    }) => {
        const page  = Number(filtros?.page  ?? 1);
        const limit = Number(filtros?.limit ?? 50);
        const offset = (page - 1) * limit;

        const conditions: string[] = [];
        const replacements: Record<string, any> = { limit, offset };

        // "Vencida" se filtra por fecha real, no por campo estatus_cxc (que se queda en PEN/PAR al
        // pasar la fecha). Igual que la pantalla: con saldo y vencimiento anterior a hoy es Vencida,
        // y Pendiente/Parcial son solo las que todavía NO han vencido.
        if (filtros?.estatus === 'ABI') {
            // "Por cobrar": todo lo que aún se debe: Pendientes, Parciales y Vencidas
            conditions.push(`(cxc.estatus_cxc IN ('PEN', 'PAR') OR (cxc.saldo_pendiente > 0 AND cxc.fecha_vencimiento < CURRENT_DATE))`);
        } else if (filtros?.estatus === 'VEN') {
            conditions.push(`cxc.saldo_pendiente > 0 AND cxc.fecha_vencimiento < CURRENT_DATE`);
        } else if (filtros?.estatus === 'PEN' || filtros?.estatus === 'PAR') {
            conditions.push(`cxc.estatus_cxc = :estatus AND NOT (cxc.saldo_pendiente > 0 AND cxc.fecha_vencimiento < CURRENT_DATE)`);
            replacements.estatus = filtros.estatus;
        } else if (filtros?.estatus) {
            conditions.push(`cxc.estatus_cxc = :estatus`);
            replacements.estatus = filtros.estatus;
        }

        if (filtros?.cliente) {
            // También busca por folio (factura o remisión) — antes solo comparaba contra el
            // nombre/RFC del cliente, así que buscar por número de folio no encontraba nada
            // aunque la cuenta sí existiera.
            conditions.push(`(
                LOWER(ca.razon_social_cliente_alm) LIKE :cliente
                OR LOWER(ca.nom_corto_cliente_alm) LIKE :cliente
                OR LOWER(ca.rfc_cliente_alm) LIKE :cliente
                OR LOWER(f.folio_factura) LIKE :cliente
                OR LOWER(r.folio_remision::text) LIKE :cliente
            )`);
            replacements.cliente = `%${filtros.cliente.toLowerCase()}%`;
        }

        // Cliente exacto (por id): lo usa la tarjeta del cliente, que no debe mezclar a otros con nombre o RFC parecido
        if (filtros?.id_cliente_alm) {
            conditions.push(`cxc.id_cliente_alm = :id_cliente_alm`);
            replacements.id_cliente_alm = filtros.id_cliente_alm;
        }

        if (filtros?.agente) {
            conditions.push(`LOWER(CONCAT(e.nombre_empleado,' ',e.ap_pat_empleado)) LIKE :agente`);
            replacements.agente = `%${filtros.agente.toLowerCase()}%`;
        }

        if (filtros?.fecha_inicio) {
            conditions.push(`cxc."createdAt"::date >= :fecha_inicio`);
            replacements.fecha_inicio = filtros.fecha_inicio;
        }
        if (filtros?.fecha_fin) {
            conditions.push(`cxc."createdAt"::date <= :fecha_fin`);
            replacements.fecha_fin = filtros.fecha_fin;
        }

        const whereClause = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

        const [rows, [{ total, saldo_total, monto_total_suma, facturado_sin_abarrotes, saldo_facturado_sin_abarrotes, num_facturas_sin_abarrotes }]] = await Promise.all([
            dbLocal.query<{
                id_cxc: string; estatus_cxc: string; monto_total: number;
                saldo_pendiente: number; fecha_vencimiento: string; createdAt: string;
                folio_factura: string | null; total_factura: number | null;
                folio_remision: string | null; id_cliente_alm: string;
                razon_social_cliente_alm: string; nom_corto_cliente_alm: string;
                rfc_cliente_alm: string | null; nombre_agente: string | null; num_comentarios: number;
            }>(`
                SELECT
                    cxc.id_cxc, cxc.estatus_cxc, cxc.monto_total, cxc.saldo_pendiente,
                    cxc.fecha_vencimiento, cxc."createdAt",
                    f.folio_factura,
                    cxc.monto_total AS total_factura,
                    r.folio_remision,
                    ca.id_cliente_alm, ca.razon_social_cliente_alm,
                    ca.nom_corto_cliente_alm, ca.rfc_cliente_alm,
                    CONCAT(e.nombre_empleado, ' ', e.ap_pat_empleado) AS nombre_agente,
                    (SELECT COUNT(*)::int FROM comentario_cxc cc WHERE cc.id_cxc = cxc.id_cxc) AS num_comentarios
                FROM cuenta_por_cobrar cxc
                JOIN  cliente_almacen   ca  ON ca.id_cliente_alm = cxc.id_cliente_alm
                LEFT JOIN facturas      f   ON f.id_factura      = cxc.id_factura
                LEFT JOIN remision      r   ON r.id_remision     = cxc.id_remision
                LEFT JOIN agente_de_venta av ON av.id_agente     = ca.id_agente_cliente_alm
                LEFT JOIN empleado      e   ON e.id_empleado     = av.id_empleado
                WHERE 1=1 ${whereClause}
                ORDER BY cxc.fecha_vencimiento ASC
                LIMIT :limit OFFSET :offset
            `, { replacements, type: QueryTypes.SELECT }),

            dbLocal.query<{ total: string; saldo_total: string; monto_total_suma: string; facturado_sin_abarrotes: string; saldo_facturado_sin_abarrotes: string; num_facturas_sin_abarrotes: string }>(`
                SELECT COUNT(*) AS total,
                       COALESCE(SUM(cxc.saldo_pendiente), 0) AS saldo_total,
                       COALESCE(SUM(cxc.monto_total), 0)     AS monto_total_suma,
                       -- Facturadas: cuentas que ya tienen factura, sin los clientes tipo abarrotes (mostrador; mismo criterio que esClienteAbarrotes)
                       COALESCE(SUM(cxc.monto_total) FILTER (WHERE cxc.id_factura IS NOT NULL AND LOWER(COALESCE(ca.nom_corto_cliente_alm, '')) NOT LIKE '%abarrot%'), 0) AS facturado_sin_abarrotes,
                       COALESCE(SUM(cxc.saldo_pendiente) FILTER (WHERE cxc.id_factura IS NOT NULL AND LOWER(COALESCE(ca.nom_corto_cliente_alm, '')) NOT LIKE '%abarrot%'), 0) AS saldo_facturado_sin_abarrotes,
                       COUNT(*) FILTER (WHERE cxc.id_factura IS NOT NULL AND LOWER(COALESCE(ca.nom_corto_cliente_alm, '')) NOT LIKE '%abarrot%') AS num_facturas_sin_abarrotes
                FROM cuenta_por_cobrar cxc
                JOIN  cliente_almacen   ca  ON ca.id_cliente_alm = cxc.id_cliente_alm
                LEFT JOIN facturas      f   ON f.id_factura      = cxc.id_factura
                LEFT JOIN remision      r   ON r.id_remision     = cxc.id_remision
                LEFT JOIN agente_de_venta av ON av.id_agente     = ca.id_agente_cliente_alm
                LEFT JOIN empleado      e   ON e.id_empleado     = av.id_empleado
                WHERE 1=1 ${whereClause}
            `, { replacements, type: QueryTypes.SELECT }),
        ]);

        // Totales de TODO lo filtrado (no solo de la página que se ve)
        return { rows, total: Number(total), totales: { saldo: Number(saldo_total), monto: Number(monto_total_suma), facturado_sin_abarrotes: Number(facturado_sin_abarrotes), saldo_facturado_sin_abarrotes: Number(saldo_facturado_sin_abarrotes), num_facturas_sin_abarrotes: Number(num_facturas_sin_abarrotes) } };
    },

    getByCliente: async (id_cliente_alm: string) => {
        return await Cuenta_Por_Cobrar.findAll({
            where: { id_cliente_alm },
            include: [
                { model: Facturas, attributes: ['id_factura', 'folio_factura', 'uuid_sat'], required: false },
                { model: Remision, attributes: ['id_remision', 'folio_remision', 'total_remision'], required: false },
            ],
            order: [['fecha_vencimiento', 'ASC']],
        });
    },

    getVencidas: async () => {
        return await Cuenta_Por_Cobrar.findAll({
            where: { estatus_cxc: 'VEN' },
            include: [
                { model: Cliente_Almacen, attributes: ['id_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm'] },
                { model: Facturas, attributes: ['id_factura', 'folio_factura'], required: false },
                { model: Remision, attributes: ['id_remision', 'folio_remision'], required: false },
            ],
            order: [['fecha_vencimiento', 'ASC']],
        });
    },

    getById: async (id_cxc: string) => {
        return await Cuenta_Por_Cobrar.findByPk(id_cxc, {
            include: [
                { model: Cliente_Almacen, attributes: ['id_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm'] },
                { model: Facturas, required: false },
                { model: Remision, required: false },
            ],
        });
    },

    create: async (data: ICreateCxC, t: Transaction) => {
        if (!data.id_factura && !data.id_remision) {
            throw new Error('Se requiere id_factura o id_remision para crear una CxC');
        }

        // El límite de crédito ya se validó antes de surtir el pedido: si llegó a facturarse es porque
        // el crédito le alcanza, así que aquí no se vuelve a validar ni se pide autorización.
        const cliente = await Cliente_Almacen.findByPk(data.id_cliente_alm, { transaction: t });
        if (!cliente) throw new Error('Cliente no encontrado');

        // ── Crear CxC ────────────────────────────────────────────────────────
        const cxc = await Cuenta_Por_Cobrar.create({
            id_cxc:            uuidv4(),
            id_factura:        data.id_factura  ?? null,
            id_remision:       data.id_remision ?? null,
            id_cliente_alm:    data.id_cliente_alm,
            monto_total:       data.monto_total,
            monto_pagado:      0,
            saldo_pendiente:   data.monto_total,
            fecha_vencimiento: data.fecha_vencimiento,
            dias_credito:      data.dias_credito,
            estatus_cxc:       'PEN',
        }, { transaction: t });

        return cxc;
    },

    aplicarPago: async (id_cxc: string, monto_pago: number, t: Transaction) => {
        const cxc = await Cuenta_Por_Cobrar.findByPk(id_cxc, { transaction: t });
        if (!cxc) throw new Error('CxC no encontrada');

        // Redondeado a centavos antes de comparar: sumar floats de dinero en JS (ej. 818.86 + 500.00 +
        // 168.59) puede dar un residuo de punto flotante como 1487.4499999999998 en vez de 1487.45 —
        // eso hacía que "nuevo_saldo <= 0" fallara por una fracción de centavo aunque Postgres, al
        // redondear la columna a 2 decimales, guardara saldo_pendiente como 0.00 (se veía pagada pero
        // el estatus se quedaba en PAR para siempre).
        const nuevo_pagado = Math.round((Number(cxc.monto_pagado) + monto_pago) * 100) / 100;
        const nuevo_saldo = Math.round((Number(cxc.monto_total) - nuevo_pagado) * 100) / 100;
        const estatus_cxc =
            nuevo_saldo <= 0 ? 'PAG' :
                nuevo_pagado > 0 ? 'PAR' : 'PEN';

        return await cxc.update({
            monto_pagado: nuevo_pagado,
            saldo_pendiente: Math.max(nuevo_saldo, 0),
            estatus_cxc,
        }, { transaction: t });
    },

    // Reversa de aplicarPago: le devuelve el monto a la cuenta (para deshacer un recibo ya aplicado).
    // Recalcula el estatus igual que al aplicar, solo que hacia atrás (VEN si ya venció y quedó sin pagar).
    revertirPago: async (id_cxc: string, monto_pago: number, t: Transaction) => {
        const cxc = await Cuenta_Por_Cobrar.findByPk(id_cxc, { transaction: t, lock: t.LOCK.UPDATE });
        if (!cxc) throw new Error('CxC no encontrada');

        // Ver comentario en aplicarPago: redondear a centavos antes de comparar contra 0.
        const nuevo_pagado = Math.round(Math.max(0, Number(cxc.monto_pagado) - monto_pago) * 100) / 100;
        const nuevo_saldo = Math.round((Number(cxc.monto_total) - nuevo_pagado) * 100) / 100;
        const vencida = !!cxc.fecha_vencimiento && new Date(cxc.fecha_vencimiento) < new Date();
        const estatus_cxc =
            nuevo_saldo <= 0 ? 'PAG' :
                nuevo_pagado > 0 ? 'PAR' :
                    (vencida ? 'VEN' : 'PEN');

        return await cxc.update({
            monto_pagado: nuevo_pagado,
            saldo_pendiente: Math.max(nuevo_saldo, 0),
            estatus_cxc,
        }, { transaction: t });
    },

    marcarVencidas: async () => {
        return await Cuenta_Por_Cobrar.update(
            { estatus_cxc: 'VEN' },
            {
                where: {
                    estatus_cxc: { [Op.in]: ['PEN', 'PAR'] },
                    fecha_vencimiento: { [Op.lt]: new Date() },
                    saldo_pendiente: { [Op.gt]: 0 },
                },
            }
        );
    },

    // ── Resumen general (Dashboard) ───────────────────────────────────────────
    // "Vencida" se calcula por fecha real (fecha_vencimiento < HOY AND saldo > 0),
    // no por el campo estatus_cxc, que depende del job marcarVencidas.
    getResumenGeneral: async () => {
        const [resumen] = await dbLocal.query<{
            total_cuentas_abiertas: number;
            cuentas_vencidas: number;
            cuentas_parciales: number;
            cuentas_pagadas: number;
            cartera_total: number;
            cartera_vencida: number;
            cartera_vigente: number;
            clientes_con_deuda: number;
            clientes_vencidos: number;
        }>(`
            SELECT
                COUNT(*)           FILTER (WHERE estatus_cxc IN ('PEN','PAR','VEN'))                                      AS total_cuentas_abiertas,
                COUNT(*)           FILTER (WHERE saldo_pendiente > 0 AND fecha_vencimiento < NOW())                        AS cuentas_vencidas,
                COUNT(*)           FILTER (WHERE estatus_cxc = 'PAR')                                                     AS cuentas_parciales,
                COUNT(*)           FILTER (WHERE estatus_cxc = 'PAG')                                                     AS cuentas_pagadas,
                COALESCE(SUM(saldo_pendiente) FILTER (WHERE estatus_cxc IN ('PEN','PAR','VEN')),                     0)   AS cartera_total,
                COALESCE(SUM(saldo_pendiente) FILTER (WHERE saldo_pendiente > 0 AND fecha_vencimiento < NOW()),       0)   AS cartera_vencida,
                COALESCE(SUM(saldo_pendiente) FILTER (WHERE estatus_cxc IN ('PEN','PAR') AND fecha_vencimiento >= NOW()), 0) AS cartera_vigente,
                COUNT(DISTINCT id_cliente_alm) FILTER (WHERE estatus_cxc IN ('PEN','PAR','VEN'))                          AS clientes_con_deuda,
                COUNT(DISTINCT id_cliente_alm) FILTER (WHERE saldo_pendiente > 0 AND fecha_vencimiento < NOW())            AS clientes_vencidos
            FROM cuenta_por_cobrar
        `, { type: QueryTypes.SELECT });

        const [{ pagos_pendientes_timbrar }] = await dbLocal.query<{ pagos_pendientes_timbrar: number }>(
            `SELECT COUNT(*) AS pagos_pendientes_timbrar FROM factura_pago_cfdi WHERE estatus_timbrado = 'PEN'`,
            { type: QueryTypes.SELECT }
        );

        const [{ pagos_pendientes_aplicar }] = await dbLocal.query<{ pagos_pendientes_aplicar: number }>(
            `SELECT COUNT(*) AS pagos_pendientes_aplicar FROM pago_cxc WHERE estatus_pago = 'CAP'`,
            { type: QueryTypes.SELECT }
        );

        return {
            ...resumen,
            total_cuentas_abiertas:  Number(resumen.total_cuentas_abiertas),
            cuentas_vencidas:        Number(resumen.cuentas_vencidas),
            cuentas_parciales:       Number(resumen.cuentas_parciales),
            cuentas_pagadas:         Number(resumen.cuentas_pagadas),
            cartera_total:           Number(resumen.cartera_total),
            cartera_vencida:         Number(resumen.cartera_vencida),
            cartera_vigente:         Number(resumen.cartera_vigente),
            clientes_con_deuda:      Number(resumen.clientes_con_deuda),
            clientes_vencidos:       Number(resumen.clientes_vencidos),
            pagos_pendientes_timbrar: Number(pagos_pendientes_timbrar),
            pagos_pendientes_aplicar: Number(pagos_pendientes_aplicar),
        };
    },

    // ── Estado de cuenta completo por cliente ─────────────────────────────────
    getEstadoCuenta: async (id_cliente_alm: string, filtros?: { fecha_inicio?: string; fecha_fin?: string }) => {
        const condFecha = filtros?.fecha_inicio && filtros?.fecha_fin
            ? `AND COALESCE(f.fecha_emision, r.fecha_remision, cxc."createdAt")::date BETWEEN :fecha_inicio AND :fecha_fin`
            : filtros?.fecha_inicio
            ? `AND COALESCE(f.fecha_emision, r.fecha_remision, cxc."createdAt")::date >= :fecha_inicio`
            : filtros?.fecha_fin
            ? `AND COALESCE(f.fecha_emision, r.fecha_remision, cxc."createdAt")::date <= :fecha_fin`
            : '';

        const cuentas = await dbLocal.query<{
            id_cxc: string;
            folio_documento: string;
            uuid_sat: string | null;
            fecha_emision: string;
            fecha_vencimiento: string;
            dias_credito: number;
            dias_vencido: number;
            es_remision: boolean;
            monto_total: number;
            monto_pagado: number;
            saldo_pendiente: number;
            estatus_cxc: string;
            pagos: string;
        }>(`
            SELECT
                cxc.id_cxc,
                COALESCE(f.folio_factura, r.folio_remision::TEXT)   AS folio_documento,
                f.uuid_sat,
                TO_CHAR(COALESCE(f.fecha_emision, r.fecha_remision, cxc."createdAt"), 'YYYY-MM-DD') AS fecha_emision,
                (cxc.id_factura IS NULL)                            AS es_remision,
                TO_CHAR(cxc.fecha_vencimiento, 'YYYY-MM-DD')        AS fecha_vencimiento,
                cxc.dias_credito,
                GREATEST(CURRENT_DATE - cxc.fecha_vencimiento, 0)   AS dias_vencido,
                cxc.monto_total,
                cxc.monto_pagado,
                cxc.saldo_pendiente,
                cxc.estatus_cxc,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id_pago_cxc',    p.id_pago_cxc,
                            'numero_recibo',  p.numero_recibo,
                            'fecha_pago',     TO_CHAR(p.fecha_pago, 'YYYY-MM-DD'),
                            'monto_pago',     p.monto_pago,
                            'forma_pago',     fp.descripcion_forma_de_pago,
                            'referencia',     p.referencia_pago,
                            'estatus_pago',   p.estatus_pago,
                            'notas',          p.notas,
                            'capturado_por',  CONCAT(ec.nombre_empleado, ' ', ec.ap_pat_empleado),
                            'aplicado_por',   CONCAT(ea.nombre_empleado, ' ', ea.ap_pat_empleado),
                            'fecha_aplicado', TO_CHAR(p.fecha_aplicado, 'YYYY-MM-DD'),
                            'uuid_cfdi_pago', fpc.uuid_cfdi_pago,
                            'pdf_cfdi',       fpc.pdf_url,
                            'estatus_cfdi',   fpc.estatus_timbrado
                        ) ORDER BY p.fecha_pago
                    ) FILTER (WHERE p.id_pago_cxc IS NOT NULL),
                    '[]'
                ) AS pagos
            FROM cuenta_por_cobrar cxc
            LEFT JOIN facturas            f   ON f.id_factura    = cxc.id_factura
            LEFT JOIN remision            r   ON r.id_remision   = cxc.id_remision
            LEFT JOIN pago_cxc            p   ON p.id_cxc        = cxc.id_cxc
                                              AND p.estatus_pago IN ('APL', 'CAP')
            LEFT JOIN cat_forma_de_pago   fp  ON fp.id_forma_de_pago = p.id_forma_pago
            LEFT JOIN empleado            ec  ON ec.id_empleado   = p.id_empleado_captura
            LEFT JOIN empleado            ea  ON ea.id_empleado   = p.id_empleado_aplica
            LEFT JOIN factura_pago_cfdi   fpc ON fpc.id_pago_cxc  = p.id_pago_cxc
            WHERE cxc.id_cliente_alm = :id_cliente_alm
            ${condFecha}
            GROUP BY cxc.id_cxc, f.folio_factura, f.uuid_sat, f.fecha_emision, r.folio_remision, r.fecha_remision
            ORDER BY cxc.fecha_vencimiento ASC
        `, {
            replacements: { id_cliente_alm, ...filtros },
            type: QueryTypes.SELECT,
        });

        // Datos del cliente + totales
        const [clienteData] = await dbLocal.query<{
            razon_social_cliente_alm: string;
            nom_corto_cliente_alm: string;
            rfc_cliente_alm: string;
            limite_credito_cliente_alm: number;
            calle_cliente_alm: string | null;
            num_telefono_cliente_alm: string | null;
            email_cliente_alm: string | null;
            plazo_pago_cliente_alm: number | null;
            nombre_agente: string | null;
        }>(`
            SELECT ca.razon_social_cliente_alm, ca.nom_corto_cliente_alm, ca.rfc_cliente_alm, ca.limite_credito_cliente_alm,
                   ca.calle_cliente_alm, ca.num_telefono_cliente_alm, ca.email_cliente_alm, ca.plazo_pago_cliente_alm,
                   NULLIF(TRIM(CONCAT_WS(' ', e.nombre_empleado, e.ap_pat_empleado)), '') AS nombre_agente
            FROM cliente_almacen ca
            LEFT JOIN agente_de_venta a ON a.id_agente = ca.id_agente_cliente_alm
            LEFT JOIN empleado e        ON e.id_empleado = a.id_empleado
            WHERE ca.id_cliente_alm = :id_cliente_alm
        `, { replacements: { id_cliente_alm }, type: QueryTypes.SELECT });

        // Empresa emisora: la que le ha facturado al cliente; si no hay, la principal
        const [emisor] = await dbLocal.query<{
            nombre: string; rfc: string | null; calle: string | null; telefono: string | null; correo: string | null;
        }>(`
            SELECT COALESCE(NULLIF(TRIM(es.nom_empre_facturacion), ''), es.nom_empre) AS nombre,
                   es.rfc_empre AS rfc, es.calle_empre AS calle, es.tele_empre AS telefono, es.correo_empre AS correo
            FROM empresa_sucursal es
            ORDER BY EXISTS (SELECT 1 FROM facturas f WHERE f.id_empresa_facturas = es.id_empre AND f.id_cliente_alm = :id_cliente_alm) DESC,
                     es.es_empresa_principal DESC NULLS LAST
            LIMIT 1
        `, { replacements: { id_cliente_alm }, type: QueryTypes.SELECT });

        // Dónde puede pagar: banco y cuenta capturados en la empresa (la principal y las que le hayan facturado al cliente)
        const cuentasPago = await dbLocal.query<{ banco: string | null; titular: string; rfc: string | null; cuenta: string; clabe: string | null }>(`
            SELECT cb.descrip_banco AS banco, es.nom_empre AS titular, es.rfc_empre AS rfc, TRIM(es.num_cuenta_banco) AS cuenta,
                   NULLIF(TRIM(to_jsonb(es)->>'clabe_empre'), '') AS clabe
            FROM empresa_sucursal es
            LEFT JOIN cat_bancos cb ON cb.id_banco::text = es.id_banco_empresa::text
            WHERE COALESCE(NULLIF(TRIM(es.num_cuenta_banco), ''), NULLIF(TRIM(to_jsonb(es)->>'clabe_empre'), '')) IS NOT NULL
              AND (es.es_empresa_principal
                   OR EXISTS (SELECT 1 FROM facturas f WHERE f.id_empresa_facturas = es.id_empre AND f.id_cliente_alm = :id_cliente_alm))
            ORDER BY es.es_empresa_principal DESC NULLS LAST, es.nom_empre
        `, { replacements: { id_cliente_alm }, type: QueryTypes.SELECT });

        const cuentasFormateadas = cuentas.map(c => ({
            ...c,
            monto_total:     Number(c.monto_total),
            monto_pagado:    Number(c.monto_pagado),
            saldo_pendiente: Number(c.saldo_pendiente),
            dias_vencido:    Number(c.dias_vencido),
            pagos: typeof c.pagos === 'string' ? JSON.parse(c.pagos) : c.pagos,
        }));

        const totalCargos  = cuentasFormateadas.reduce((s, c) => s + c.monto_total, 0);
        const totalAbonos  = cuentasFormateadas.reduce((s, c) => s + c.monto_pagado, 0);
        const saldoTotal   = cuentasFormateadas.reduce((s, c) => s + c.saldo_pendiente, 0);

        return {
            emisor: emisor ?? null,
            cuentas_pago: cuentasPago,
            cliente: {
                ...clienteData,
                limite_credito_cliente_alm: Number(clienteData?.limite_credito_cliente_alm ?? 0),
            },
            resumen: {
                total_cargos:  +totalCargos.toFixed(2),
                total_abonos:  +totalAbonos.toFixed(2),
                saldo_total:   +saldoTotal.toFixed(2),
                total_cuentas: cuentasFormateadas.length,
                cuentas_vencidas: cuentasFormateadas.filter(c => c.estatus_cxc === 'VEN').length,
            },
            cuentas: cuentasFormateadas,
        };
    },

    // ── Clientes con saldo pendiente y sus CxC individuales ──────────────────
    // id_agente: si se pasa, filtra solo los clientes de ese agente
    getClientesDeudores: async (id_agente?: string) => {
        const filtroAgente = id_agente
            ? `AND ca.id_agente_cliente_alm = :id_agente`
            : '';

        const filas = await dbLocal.query<{
            id_cliente_alm: string;
            razon_social: string;
            nom_corto: string;
            rfc: string;
            total_saldo: number;
            cuentas: string;
        }>(`
            SELECT
                ca.id_cliente_alm,
                ca.razon_social_cliente_alm                         AS razon_social,
                ca.nom_corto_cliente_alm                            AS nom_corto,
                ca.rfc_cliente_alm                                  AS rfc,
                COALESCE(SUM(cxc.saldo_pendiente), 0)               AS total_saldo,
                JSON_AGG(
                    JSON_BUILD_OBJECT(
                        'id_cxc',            cxc.id_cxc,
                        'folio_documento',   COALESCE(f.folio_factura, r.folio_remision::TEXT),
                        'monto_total',       cxc.monto_total,
                        'monto_pagado',      cxc.monto_pagado,
                        'saldo_pendiente',   cxc.saldo_pendiente,
                        'saldo_en_revision', COALESCE((SELECT SUM(p2.monto_pago) FROM pago_cxc p2 WHERE p2.id_cxc = cxc.id_cxc AND p2.estatus_pago = 'CAP'), 0),
                        'saldo_disponible',  GREATEST(cxc.saldo_pendiente - COALESCE((SELECT SUM(p2.monto_pago) FROM pago_cxc p2 WHERE p2.id_cxc = cxc.id_cxc AND p2.estatus_pago = 'CAP'), 0), 0),
                        'fecha_vencimiento', TO_CHAR(cxc.fecha_vencimiento, 'YYYY-MM-DD'),
                        'estatus_cxc',       cxc.estatus_cxc
                    ) ORDER BY cxc.fecha_vencimiento
                ) AS cuentas
            FROM cuenta_por_cobrar cxc
            JOIN  cliente_almacen ca ON ca.id_cliente_alm = cxc.id_cliente_alm
            LEFT JOIN facturas     f  ON f.id_factura      = cxc.id_factura
            LEFT JOIN remision     r  ON r.id_remision     = cxc.id_remision
            WHERE cxc.estatus_cxc IN ('PEN', 'PAR', 'VEN')
            ${filtroAgente}
            GROUP BY ca.id_cliente_alm, ca.razon_social_cliente_alm, ca.nom_corto_cliente_alm, ca.rfc_cliente_alm
            ORDER BY total_saldo DESC
        `, {
            replacements: id_agente ? { id_agente } : {},
            type: QueryTypes.SELECT,
        });

        return filas.map(f => ({
            ...f,
            total_saldo: Number(f.total_saldo),
            cuentas: (typeof f.cuentas === 'string' ? JSON.parse(f.cuentas) : f.cuentas).map((c: any) => ({
                ...c,
                monto_total:       Number(c.monto_total),
                monto_pagado:      Number(c.monto_pagado),
                saldo_pendiente:   Number(c.saldo_pendiente),
                saldo_en_revision: Number((c as any).saldo_en_revision ?? 0),
                saldo_disponible:  Number((c as any).saldo_disponible ?? c.saldo_pendiente),
            })),
        }));
    },

    // ── Antigüedad de saldos ──────────────────────────────────────────────────
    getAntiguedadSaldos: async (id_cliente_alm?: string) => {
        const whereClause = id_cliente_alm ? `AND cxc.id_cliente_alm = :id_cliente_alm` : '';

        const filas = await dbLocal.query<{
            id_cliente_alm: string;
            razon_social: string;
            nom_corto: string;
            corriente: number;
            dias_1_30: number;
            dias_31_60: number;
            dias_61_90: number;
            mas_90: number;
            total_saldo: number;
        }>(`
            SELECT
                ca.id_cliente_alm,
                ca.razon_social_cliente_alm                                               AS razon_social,
                ca.nom_corto_cliente_alm                                                  AS nom_corto,
                COALESCE(SUM(cxc.saldo_pendiente)
                    FILTER (WHERE cxc.fecha_vencimiento >= CURRENT_DATE),              0) AS corriente,
                COALESCE(SUM(cxc.saldo_pendiente)
                    FILTER (WHERE CURRENT_DATE - cxc.fecha_vencimiento BETWEEN 1  AND 30),  0) AS dias_1_30,
                COALESCE(SUM(cxc.saldo_pendiente)
                    FILTER (WHERE CURRENT_DATE - cxc.fecha_vencimiento BETWEEN 31 AND 60),  0) AS dias_31_60,
                COALESCE(SUM(cxc.saldo_pendiente)
                    FILTER (WHERE CURRENT_DATE - cxc.fecha_vencimiento BETWEEN 61 AND 90),  0) AS dias_61_90,
                COALESCE(SUM(cxc.saldo_pendiente)
                    FILTER (WHERE CURRENT_DATE - cxc.fecha_vencimiento > 90),              0) AS mas_90,
                COALESCE(SUM(cxc.saldo_pendiente),                                         0) AS total_saldo
            FROM cuenta_por_cobrar cxc
            JOIN cliente_almacen ca ON ca.id_cliente_alm = cxc.id_cliente_alm
            WHERE cxc.estatus_cxc IN ('PEN', 'PAR', 'VEN')
            ${whereClause}
            GROUP BY ca.id_cliente_alm, ca.razon_social_cliente_alm, ca.nom_corto_cliente_alm
            HAVING COALESCE(SUM(cxc.saldo_pendiente), 0) > 0
            ORDER BY total_saldo DESC
        `, {
            replacements: id_cliente_alm ? { id_cliente_alm } : {},
            type: QueryTypes.SELECT,
        });

        const totales = filas.reduce(
            (acc, f) => ({
                corriente:   acc.corriente   + Number(f.corriente),
                dias_1_30:   acc.dias_1_30   + Number(f.dias_1_30),
                dias_31_60:  acc.dias_31_60  + Number(f.dias_31_60),
                dias_61_90:  acc.dias_61_90  + Number(f.dias_61_90),
                mas_90:      acc.mas_90      + Number(f.mas_90),
                total_saldo: acc.total_saldo + Number(f.total_saldo),
            }),
            { corriente: 0, dias_1_30: 0, dias_31_60: 0, dias_61_90: 0, mas_90: 0, total_saldo: 0 }
        );

        return {
            clientes: filas.map(f => ({
                ...f,
                corriente:   Number(f.corriente),
                dias_1_30:   Number(f.dias_1_30),
                dias_31_60:  Number(f.dias_31_60),
                dias_61_90:  Number(f.dias_61_90),
                mas_90:      Number(f.mas_90),
                total_saldo: Number(f.total_saldo),
            })),
            totales: {
                corriente:   +totales.corriente.toFixed(2),
                dias_1_30:   +totales.dias_1_30.toFixed(2),
                dias_31_60:  +totales.dias_31_60.toFixed(2),
                dias_61_90:  +totales.dias_61_90.toFixed(2),
                mas_90:      +totales.mas_90.toFixed(2),
                total_saldo: +totales.total_saldo.toFixed(2),
            },
        };
    },

    // ── Saldo deudor al día X ─────────────────────────────────────────────────
    //
    //  Reconstituye el saldo de un cliente en una fecha de corte pasada.
    //  Lógica:
    //    · Solo considera CxC creadas ≤ fecha_corte
    //    · Monto original = total de la factura o remisión (no el monto_total actual,
    //      que puede haber sido modificado por devoluciones posteriores)
    //    · Pagado hasta esa fecha = Σ pago_cxc.monto_pago donde
    //        fecha_pago ≤ fecha_corte  Y  estatus IN ('APL','DEV')
    //    · Solo devuelve filas con saldo > 0 en esa fecha
    //
    getSaldoHistorico: async (id_cliente_alm: string, fecha_corte: string): Promise<{
        cliente: { razon_social: string; nom_corto: string; rfc: string } | null;
        fecha_corte: string;
        resumen: {
            total_saldo:   number;
            total_vencido: number;
            total_vigente: number;
            num_facturas:  number;
        };
        detalle: Array<{
            id_cxc:           string;
            folio_documento:  string;
            fecha_emision:    string;
            fecha_vencimiento: string;
            monto_original:   number;
            pagado_hasta_fecha: number;
            saldo_en_fecha:   number;
            vencida_en_fecha: boolean;
        }>;
    }> => {
        // ── 1. Datos del cliente ──────────────────────────────────────────────
        const cliente = await Cliente_Almacen.findByPk(id_cliente_alm, {
            attributes: ['razon_social_cliente_alm', 'nom_corto_cliente_alm', 'rfc_cliente_alm'],
        });

        // ── 2. Detalle de CxC con saldo en la fecha de corte ─────────────────
        const rows = await dbLocal.query<{
            id_cxc:             string;
            folio_documento:    string;
            fecha_emision:      string;
            fecha_vencimiento:  string;
            monto_original:     string;
            pagado_hasta_fecha: string;
            saldo_en_fecha:     string;
            vencida_en_fecha:   boolean;
        }>(`
            SELECT
                cxc.id_cxc,
                COALESCE(f.folio_factura, r.folio_remision::TEXT, '—')  AS folio_documento,
                TO_CHAR(cxc."createdAt"::DATE, 'YYYY-MM-DD')            AS fecha_emision,
                TO_CHAR(cxc.fecha_vencimiento,  'YYYY-MM-DD')           AS fecha_vencimiento,
                COALESCE(f.total_factura, r.total_remision, cxc.monto_total)
                                                                         AS monto_original,
                COALESCE(SUM(
                    CASE WHEN p.estatus_pago IN ('APL','DEV')
                              AND p.fecha_pago::DATE <= :fecha_corte
                         THEN p.monto_pago ELSE 0 END
                ), 0)                                                    AS pagado_hasta_fecha,
                GREATEST(0,
                    COALESCE(f.total_factura, r.total_remision, cxc.monto_total)
                    - COALESCE(SUM(
                        CASE WHEN p.estatus_pago IN ('APL','DEV')
                                  AND p.fecha_pago::DATE <= :fecha_corte
                             THEN p.monto_pago ELSE 0 END
                      ), 0)
                )                                                        AS saldo_en_fecha,
                (cxc.fecha_vencimiento < :fecha_corte::DATE)            AS vencida_en_fecha
            FROM cuenta_por_cobrar      cxc
            LEFT JOIN facturas          f ON f.id_factura  = cxc.id_factura
            LEFT JOIN remision          r ON r.id_remision = cxc.id_remision
            LEFT JOIN pago_cxc          p ON p.id_cxc      = cxc.id_cxc
            WHERE cxc.id_cliente_alm = :id_cliente_alm
              AND cxc."createdAt"::DATE <= :fecha_corte
            GROUP BY
                cxc.id_cxc, cxc."createdAt", cxc.fecha_vencimiento, cxc.monto_total,
                f.folio_factura, f.total_factura,
                r.folio_remision, r.total_remision
            HAVING GREATEST(0,
                COALESCE(f.total_factura, r.total_remision, cxc.monto_total)
                - COALESCE(SUM(
                    CASE WHEN p.estatus_pago IN ('APL','DEV')
                              AND p.fecha_pago::DATE <= :fecha_corte
                         THEN p.monto_pago ELSE 0 END
                  ), 0)
            ) > 0
            ORDER BY cxc."createdAt" ASC
        `, {
            replacements: { id_cliente_alm, fecha_corte },
            type: QueryTypes.SELECT,
        });

        const detalle = rows.map(r => ({
            id_cxc:             r.id_cxc,
            folio_documento:    r.folio_documento,
            fecha_emision:      r.fecha_emision,
            fecha_vencimiento:  r.fecha_vencimiento,
            monto_original:     +Number(r.monto_original).toFixed(2),
            pagado_hasta_fecha: +Number(r.pagado_hasta_fecha).toFixed(2),
            saldo_en_fecha:     +Number(r.saldo_en_fecha).toFixed(2),
            vencida_en_fecha:   Boolean(r.vencida_en_fecha),
        }));

        const total_saldo   = detalle.reduce((s, r) => s + r.saldo_en_fecha, 0);
        const total_vencido = detalle.filter(r => r.vencida_en_fecha).reduce((s, r) => s + r.saldo_en_fecha, 0);

        return {
            cliente: cliente ? {
                razon_social: (cliente as any).razon_social_cliente_alm,
                nom_corto:    (cliente as any).nom_corto_cliente_alm,
                rfc:          (cliente as any).rfc_cliente_alm,
            } : null,
            fecha_corte,
            resumen: {
                total_saldo:   +total_saldo.toFixed(2),
                total_vencido: +total_vencido.toFixed(2),
                total_vigente: +(total_saldo - total_vencido).toFixed(2),
                num_facturas:  detalle.length,
            },
            detalle,
        };
    },

    // ── Saldos globales de TODOS los clientes al día X ────────────────────────
    getSaldosGlobalesClientes: async (fecha_corte: string) => {
        return await dbLocal.query<{
            id_cliente_alm: string;
            nombre:         string;
            rfc:            string;
            num_facturas:   number;
            total_saldo:    string;
            total_vencido:  string;
            total_vigente:  string;
        }>(`
            SELECT
                ca.id_cliente_alm,
                COALESCE(ca.nom_corto_cliente_alm, ca.razon_social_cliente_alm) AS nombre,
                COALESCE(ca.rfc_cliente_alm, '')   AS rfc,
                COUNT(DISTINCT cxc.id_cxc)::int    AS num_facturas,
                COALESCE(SUM(
                    GREATEST(0,
                        COALESCE(f.total_factura, r.total_remision, cxc.monto_total)
                        - COALESCE((
                            SELECT SUM(pg.monto_pago) FROM pago_cxc pg
                            WHERE pg.id_cxc = cxc.id_cxc
                              AND pg.estatus_pago IN ('APL','DEV')
                              AND pg.fecha_pago::DATE <= :fecha_corte
                        ), 0)
                    )
                ), 0) AS total_saldo,
                COALESCE(SUM(
                    CASE WHEN cxc.fecha_vencimiento < :fecha_corte::DATE THEN
                        GREATEST(0,
                            COALESCE(f.total_factura, r.total_remision, cxc.monto_total)
                            - COALESCE((
                                SELECT SUM(pg.monto_pago) FROM pago_cxc pg
                                WHERE pg.id_cxc = cxc.id_cxc
                                  AND pg.estatus_pago IN ('APL','DEV')
                                  AND pg.fecha_pago::DATE <= :fecha_corte
                            ), 0)
                        )
                    ELSE 0 END
                ), 0) AS total_vencido,
                COALESCE(SUM(
                    CASE WHEN cxc.fecha_vencimiento >= :fecha_corte::DATE THEN
                        GREATEST(0,
                            COALESCE(f.total_factura, r.total_remision, cxc.monto_total)
                            - COALESCE((
                                SELECT SUM(pg.monto_pago) FROM pago_cxc pg
                                WHERE pg.id_cxc = cxc.id_cxc
                                  AND pg.estatus_pago IN ('APL','DEV')
                                  AND pg.fecha_pago::DATE <= :fecha_corte
                            ), 0)
                        )
                    ELSE 0 END
                ), 0) AS total_vigente
            FROM cliente_almacen      ca
            INNER JOIN cuenta_por_cobrar cxc ON cxc.id_cliente_alm = ca.id_cliente_alm
                AND cxc."createdAt"::DATE <= :fecha_corte
            LEFT JOIN facturas  f ON f.id_factura  = cxc.id_factura
            LEFT JOIN remision  r ON r.id_remision = cxc.id_remision
            GROUP BY ca.id_cliente_alm, ca.nom_corto_cliente_alm, ca.razon_social_cliente_alm, ca.rfc_cliente_alm
            HAVING COALESCE(SUM(
                GREATEST(0,
                    COALESCE(f.total_factura, r.total_remision, cxc.monto_total)
                    - COALESCE((
                        SELECT SUM(pg.monto_pago) FROM pago_cxc pg
                        WHERE pg.id_cxc = cxc.id_cxc
                          AND pg.estatus_pago IN ('APL','DEV')
                          AND pg.fecha_pago::DATE <= :fecha_corte
                    ), 0)
                )
            ), 0) > 0
            ORDER BY total_saldo DESC
        `, { replacements: { fecha_corte }, type: QueryTypes.SELECT });
    },
};
