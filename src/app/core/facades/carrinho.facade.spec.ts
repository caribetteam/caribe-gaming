import { carrinhoAposPrimeiraLeitura, mesclarCarrinhos } from './carrinho.facade';
import { ItemCarrinho } from '../models/item-carrinho';

const item = (id: number, quantidade = 1): ItemCarrinho => ({
  id,
  nome: `Jogo ${id}`,
  preco: 10,
  quantidade,
  imagemUrl: '',
  plataforma: 'PC',
  categoria: 'Ação',
});

describe('carrinhoAposPrimeiraLeitura', () => {
  const uid = 'user-1';

  it('uses the cloud cart when the local copy already belongs to this account', () => {
    const resultado = carrinhoAposPrimeiraLeitura({
      uid,
      itensNuvem: [item(1, 2)],
      itensLocais: [item(1, 2)],
      donoLocal: uid,
      alteradoDuranteCarga: false,
    });
    expect(resultado).toEqual({ itens: [item(1, 2)], salvar: false });
  });

  it('keeps an item added while the cloud was still loading (it used to be lost)', () => {
    const resultado = carrinhoAposPrimeiraLeitura({
      uid,
      itensNuvem: [item(1)],
      itensLocais: [item(1), item(2)], // o item 2 foi adicionado durante a carga
      donoLocal: uid,
      alteradoDuranteCarga: true,
    });
    expect(resultado.itens.map((i) => i.id)).toEqual([1, 2]);
    expect(resultado.salvar).toBe(true);
  });

  it('merges a cart built without login into the cloud cart', () => {
    const resultado = carrinhoAposPrimeiraLeitura({
      uid,
      itensNuvem: [item(1, 1)],
      itensLocais: [item(1, 2), item(3)],
      donoLocal: null,
      alteradoDuranteCarga: false,
    });
    expect(resultado.itens).toEqual([item(1, 3), item(3)]);
    expect(resultado.salvar).toBe(true);
  });

  it('fixes exaggerated quantities that were saved in the cloud', () => {
    const resultado = carrinhoAposPrimeiraLeitura({
      uid,
      itensNuvem: [item(1, 500)],
      itensLocais: [],
      donoLocal: uid,
      alteradoDuranteCarga: false,
    });
    expect(resultado.itens[0]!.quantidade).toBe(10);
    expect(resultado.salvar).toBe(true);
  });
});

describe('mesclarCarrinhos', () => {
  it('does not change the cloud items it receives', () => {
    const nuvem = [item(1, 1)];
    mesclarCarrinhos(nuvem, [item(1, 2)]);
    expect(nuvem[0]!.quantidade).toBe(1);
  });
});
