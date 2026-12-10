import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { db } from './config/firebase';
import pedidosRoutes from './routes/pedidos';
import produtosRoutes from './routes/produto';
import mercadoPagoRoutes from './routes/mercadopago';

const app = express();

app.use(
  cors({
    origin: ['http://localhost:4200', 'https://caribesgaming.vercel.app'],
  }),
);

app.use(express.json());

app.use('/api/pedidos', pedidosRoutes);
app.use('/api/produtos', produtosRoutes);
app.use('/api/mercado-pago', mercadoPagoRoutes);

app.get('/api/status', (_req, res) => {
  res.json({
    message: 'Backend do Caribe Gaming funcionando!',
    status: 'online',
    database: 'Firebase Firestore',
  });
});

async function startServer() {
  const PORT = Number(process.env['PORT']) || 4000;

  try {
    const teste = await db.collection('produtos').limit(1).get();
    console.log(`Firebase conectado. Produtos encontrados: ${teste.size}`);
  } catch (error) {
    console.error('Erro ao conectar ao Firebase:', error);
    process.exit(1);
  }

  app.listen(PORT, () => {
    console.log(`Backend rodando em http://localhost:${PORT}`);
  });
}

startServer();
