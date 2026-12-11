export interface IVentaPago {
    id_venta_pago: string;
    id_venta: string;
    id_metodo_pago: string;
    monto: number;
   
}
export interface ICreateOrUpdateVentaPago {
  id_venta: string;
  id_metodo_pago: string;
  monto: number;
  autorizacion_terminal?: string | null;
  referencia_terminal?: string | null;
  ultimos4_tarjeta?: string | null;
  marca_tarjeta?: string | null;
  modo_terminal?: string | null;
}

export interface IVentaPagoInput {
  id_venta: string;
  id_metodo_pago: string;
  monto: number;
  autorizacion_terminal?: string | null;
  referencia_terminal?: string | null;
  ultimos4_tarjeta?: string | null;
  marca_tarjeta?: string | null;
  modo_terminal?: string | null;
}