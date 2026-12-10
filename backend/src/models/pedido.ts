export interface ItemPedido {
  produtoId: string;
  nome: string;
  quantidade: number;
  precoUnitario: number;
}

export interface Pedido {
  itens: ItemPedido[];
  total: number;
  status: 'pendente' | 'pago' | 'cancelado';
  paymentId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}
