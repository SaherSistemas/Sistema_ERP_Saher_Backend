import {
  Table,
  HasOne,
  Column,
  Model,
  HasMany,
  PrimaryKey,
  DataType,
  ForeignKey,
  Default,
  BelongsTo,
} from "sequelize-typescript";
import Venta from "./Venta";
import Metodo_de_Pago from "../Caja/Metodo_de_Pago";

@Table({
  tableName: "venta_pago"

})
class Venta_Pago extends Model {
  @PrimaryKey
  @Column({
    type: DataType.UUID,
  })
  declare id_venta_pago: string;

  @ForeignKey(() => Venta)
  @Column({
    type: DataType.UUID,
  })
  declare id_venta: string;
  @BelongsTo(() => Venta)
  venta: Venta;

  @ForeignKey(() => Metodo_de_Pago)
  @Column(DataType.UUID)
  declare id_metodo_pago: string;

  @BelongsTo(() => Metodo_de_Pago)
  declare metodo_pago: Metodo_de_Pago;

  @Column({
    type: DataType.DECIMAL(12, 2),
  })
  declare monto: number;

  // ── Datos de la terminal bancaria (solo pagos con tarjeta cobrados por terminal) ──
  @Column({ type: DataType.STRING(30), allowNull: true })
  declare autorizacion_terminal: string | null;

  @Column({ type: DataType.STRING(60), allowNull: true })
  declare referencia_terminal: string | null;

  @Column({ type: DataType.STRING(4), allowNull: true })
  declare ultimos4_tarjeta: string | null;

  @Column({ type: DataType.STRING(20), allowNull: true })
  declare marca_tarjeta: string | null;

  /** MANUAL | SIMULADOR | PAX ... (cómo se obtuvo la aprobación) */
  @Column({ type: DataType.STRING(20), allowNull: true })
  declare modo_terminal: string | null;
}
export default Venta_Pago;
