import { Router } from 'express';
import { db } from '../config/firebase';

const router = Router();
const produtosCollection = db.collection('produtos');

// Listar produtos ativos
router.get('/', async (_req, res) => {
  try {
    const snapshot = await produtosCollection.where('ativo', '==', true).get();

    const produtos = snapshot.docs.map((doc) => ({
      ...doc.data(),
      documentoId: doc.id,
    }));

    res.json(produtos);
  } catch (error) {
    console.error('Erro ao buscar produtos:', error);

    res.status(500).json({
      mensagem: 'Erro ao buscar produtos.',
    });
  }
});

// Cadastrar produto
router.post('/', async (req, res) => {
  try {
    const { produtoId, nome, preco, imagem, ativo } = req.body;

    if (!produtoId || !nome || typeof preco !== 'number' || preco <= 0) {
      return res.status(400).json({
        mensagem: 'Produto inválido. Informe ID, nome e preço maior que zero.',
      });
    }

    const produto = {
      produtoId: String(produtoId),
      nome,
      preco,
      imagem: imagem || '',
      ativo: ativo !== false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const docRef = await produtosCollection.add(produto);

    res.status(201).json({
      documentoId: docRef.id,
      ...produto,
    });
  } catch (error) {
    console.error('Erro ao cadastrar produto:', error);

    res.status(400).json({
      mensagem: 'Não foi possível cadastrar o produto.',
    });
  }
});

export default router;
