export interface Produto {
  produtoId: string;
  nome: string;
  preco: number;
  imagem?: string;
  ativo: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}
