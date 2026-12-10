import { Router } from 'express';
import { db } from '../config/firebase';

const router = Router();
const pedidosCollection = db.collection('pedidos');
const produtosCollection = db.collection('produtos');

router.post('/', async (req, res) => {
  try {
    const { itens } = req.body;

    if (!Array.isArray(itens) || itens.length === 0) {
      return res.status(400).json({
        mensagem: 'O pedido precisa ter pelo menos um produto.',
      });
    }

    let total = 0;
    const itensPedido = [];

    for (const item of itens) {
      const produtoId = String(item.produtoId);

      const snapshot = await produtosCollection
        .where('produtoId', '==', produtoId)
        .where('ativo', '==', true)
        .limit(1)
        .get();

      if (snapshot.empty) {
        return res.status(404).json({
          mensagem: `Produto ${produtoId} não encontrado.`,
        });
      }

      const produto = snapshot.docs[0].data();
      const quantidade = Number(item.quantidade);

      if (!Number.isInteger(quantidade) || quantidade < 1) {
        return res.status(400).json({
          mensagem: 'Quantidade inválida.',
        });
      }

      const precoUnitario = Number(produto.preco);

      total += precoUnitario * quantidade;

      itensPedido.push({
        produtoId,
        nome: produto.nome,
        quantidade,
        precoUnitario,
      });
    }

    const pedido = {
      itens: itensPedido,
      total,
      status: 'pendente',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const docRef = await pedidosCollection.add(pedido);

    return res.status(201).json({
      id: docRef.id,
      ...pedido,
    });
  } catch (error) {
    console.error('Erro ao criar pedido:', error);

    return res.status(500).json({
      mensagem: 'Erro ao criar pedido.',
      detalhe: error instanceof Error ? error.message : String(error),
    });
  }
});

export default router;
