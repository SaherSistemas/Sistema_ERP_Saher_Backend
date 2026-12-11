import {
    Table, Column, Model, PrimaryKey, DataType, Default,
    ForeignKey, BelongsTo, HasMany,
} from 'sequelize-typescript';
import Empresa_Sucursal from '../../../../models/Empresa_Sucursal/Empresa_Sucursal';
import Detalle_Inventario from './Detalle_Inventario';

export type TipoInventario = 'GENERAL' | 'PASILLO' | 'TARIMA' | 'UBICACION' | 'ARTICULO' | 'SIN_UBICACION' | 'ROTACION' | 'MULTILOTE';
// Inventario "de verdad" (se aplica al stock) o "de práctica / de seguimiento" (se cuenta para ver las diferencias, pero NUNCA
// se aplica). Todos los tipos lo permiten: se guarda en filtro.aplicar_cambios.
//  · Por movimiento y varios lotes (los primeros que tuvieron la opción): siguen siendo de seguimiento salvo que se pida aplicar.
//  · Los demás tipos (general, ubicación, artículo, categoría, aleatorio…): son de verdad salvo que se marquen de práctica
//    (aplicar_cambios === false). Así los inventarios creados antes de este cambio no se modifican.
export const TIPOS_CON_OPCION_APLICAR: TipoInventario[] = ['ROTACION', 'MULTILOTE'];
export const esSoloSeguimiento = (inv: { tipo_inventario: TipoInventario; filtro?: any }): boolean => {
    const aplicar = (inv.filtro as any)?.aplicar_cambios;
    return TIPOS_CON_OPCION_APLICAR.includes(inv.tipo_inventario) ? aplicar !== true : aplicar === false;
};
export type StatusInventario = 'BORRADOR' | 'EN_CONTEO' | 'TERMINADO' | 'APLICADO' | 'CANCELADO';

@Table({ tableName: 'inventario', timestamps: true })
export default class Inventario extends Model {
    @PrimaryKey
    @Default(DataType.UUIDV4)
    @Column(DataType.UUID)
    declare id_inventario: string;

    @ForeignKey(() => Empresa_Sucursal)
    @Column({ type: DataType.UUID, allowNull: false })
    declare id_empresa_sucursal: string;

    @Column({ type: DataType.STRING(20), allowNull: false })
    declare tipo_inventario: TipoInventario;

    @Column({ type: DataType.STRING(20), allowNull: false, defaultValue: 'BORRADOR' })
    declare status: StatusInventario;

    // Snapshot del filtro usado al crear (pasillo, id_ubicacion, id_articulo, etc.)
    @Column({ type: DataType.JSONB, allowNull: true })
    declare filtro: object | null;

    @Column({ type: DataType.DATE, allowNull: true })
    declare fecha_aplicacion: Date | null;

    // UUID del empleado que creó
    @Column({ type: DataType.UUID, allowNull: true })
    declare creado_por: string | null;

    // UUID del empleado que aplicó
    @Column({ type: DataType.UUID, allowNull: true })
    declare aplicado_por: string | null;

    @Column({ type: DataType.TEXT, allowNull: true })
    declare notas: string | null;

    @BelongsTo(() => Empresa_Sucursal)
    declare empresa?: Empresa_Sucursal;

    @HasMany(() => Detalle_Inventario, { foreignKey: 'id_inventario' })
    declare detalles?: Detalle_Inventario[];
}
