import { Component, OnInit, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpErrorResponse } from '@angular/common/http';
import { Observable, finalize } from 'rxjs';
import { AuthFacade } from '../../core/facades/auth.facade';
import {
  AdminDataService,
  AdminOrder,
  AdminOrderAction,
  AdminOrderDetail,
  AdminProduct,
  AdminSummary,
  AdminUser,
  AuditEntry,
  KeyStock,
} from '../../core/services/admin-data.service';
import { forkJoin } from 'rxjs';
import { StatusPedido, mensagemDeErro } from '../../core/services/checkout-api.service';
import { CATALOGO } from '../../core/models/jogo';

type Aba = 'resumo' | 'pedidos' | 'jogos' | 'usuarios' | 'auditoria';
type AcaoComMotivo = 'cancel' | 'mark_paid' | 'complete';
type FiltroJogos = 'todos' | 'a-venda' | 'fora' | 'sem-chave' | 'esperando';

/** Uma linha da aba Jogos: o jogo da loja com a regra do admin e o estoque de chaves. */
export interface JogoAdmin {
  appid: number;
  nome: string;
  /** Regra do admin (preço próprio / fora de venda). null = segue a Steam e está à venda. */
  regra: AdminProduct | null;
  aVenda: boolean;
  /** Preço próprio em centavos; null = preço da Steam. */
  precoProprio: number | null;
  disponiveis: number;
  vendidas: number;
  esperando: number;
}

const PAGINA_JOGOS = 50;

/** Aceita o número do jogo ou o link da página dele na Steam. */
export function appidDoTexto(texto: string): number | null {
  const t = texto.trim();
  const link = t.match(/store\.steampowered\.com\/app\/(\d{1,10})/i);
  const numero = link?.[1] ?? (/^\d{1,10}$/.test(t) ? t : null);
  return numero ? Number(numero) : null;
}

/** "49,90" -> 4990. Vazio -> null. Inválido -> NaN. */
function centavosDoTexto(texto: string): number | null {
  const t = texto.trim();
  if (!t) return null;
  const valor = Number(t.replace(/[R$\s]/g, '').replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(valor) && valor >= 0 ? Math.round(valor * 100) : NaN;
}

const STATUS_NOMES: Record<StatusPedido, string> = {
  pending: 'Criado',
  payment_pending: 'Aguardando pagamento',
  paid: 'Pago',
  completed: 'Concluído',
  failed: 'Recusado',
  cancelled: 'Cancelado',
};

@Component({
  selector: 'app-admin',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './admin.html',
  styleUrl: './admin.css',
  host: { '(document:keydown.escape)': 'fecharJanelas()' },
})
export class Admin implements OnInit {
  authFacade = inject(AuthFacade);
  private api = inject(AdminDataService);
  private platformId = inject(PLATFORM_ID);

  readonly abas: { id: Aba; nome: string }[] = [
    { id: 'resumo', nome: 'Resumo' },
    { id: 'pedidos', nome: 'Pedidos' },
    { id: 'jogos', nome: 'Jogos' },
    { id: 'usuarios', nome: 'Usuários' },
    { id: 'auditoria', nome: 'Auditoria' },
  ];
  readonly statusLista = Object.keys(STATUS_NOMES) as StatusPedido[];

  aba = signal<Aba>('resumo');
  carregando = signal(false);
  erro = signal<string | null>(null);
  sucesso = signal<string | null>(null);

  // Resumo
  resumo = signal<AdminSummary | null>(null);

  // Pedidos
  pedidos = signal<AdminOrder[]>([]);
  filtroStatus = '';
  filtroBusca = '';
  /** Cursores das páginas já vistas (para voltar). */
  private cursores: (string | null)[] = [null];
  paginaPedidos = signal(0);
  proximoCursor = signal<string | null>(null);
  pedidoDetalhe = signal<AdminOrderDetail | null>(null);
  historicoPedido = signal<AuditEntry[]>([]);
  acaoPendente = signal<AcaoComMotivo | null>(null);
  motivoAcao = '';

  // Jogos (regras do catálogo + estoque de chaves)
  produtos = signal<AdminProduct[]>([]);
  estoque = signal<KeyStock[]>([]);
  buscaJogo = signal('');
  filtroJogos = signal<FiltroJogos>('todos');
  limiteJogos = signal(PAGINA_JOGOS);
  /** Jogo aberto na janela "Gerenciar". */
  jogoAberto = signal<number | null>(null);
  precoModo: 'steam' | 'proprio' = 'steam';
  precoTexto = '';
  chavesTexto = '';
  /** Janela "Adicionar jogo". */
  adicionando = signal(false);
  novoJogoTexto = '';
  novoJogo = signal<{ appid: number; nome: string; capa: string } | null>(null);
  novoJogoPreco = '';
  buscandoSteam = signal(false);

  readonly jogos = computed<JogoAdmin[]>(() => {
    const regras = new Map(this.produtos().map((p) => [p.steam_app_id, p]));
    const chaves = new Map(this.estoque().map((k) => [Number(k.product_id), k]));
    const nomes = new Map<number, string>();
    for (const j of CATALOGO) nomes.set(j.appid, j.nome);
    for (const p of this.produtos()) if (!nomes.has(p.steam_app_id)) nomes.set(p.steam_app_id, p.name);
    for (const k of this.estoque()) if (!nomes.has(Number(k.product_id))) nomes.set(Number(k.product_id), `Jogo ${k.product_id}`);

    return [...nomes.entries()]
      .map(([appid, nome]) => {
        const regra = regras.get(appid) ?? null;
        const k = chaves.get(appid);
        return {
          appid,
          nome: regra?.name || nome,
          regra,
          aVenda: regra ? regra.active : true,
          precoProprio: regra?.price_cents_override ?? null,
          disponiveis: k?.available ?? 0,
          vendidas: k?.sold ?? 0,
          esperando: k?.waiting ?? 0,
        };
      })
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  });

  readonly contagemJogos = computed(() => {
    const todos = this.jogos();
    return {
      todos: todos.length,
      'a-venda': todos.filter((j) => j.aVenda).length,
      fora: todos.filter((j) => !j.aVenda).length,
      'sem-chave': todos.filter((j) => j.aVenda && j.disponiveis === 0).length,
      esperando: todos.filter((j) => j.esperando > 0).length,
    } as Record<FiltroJogos, number>;
  });

  readonly jogosFiltrados = computed(() => {
    const termo = this.buscaJogo().trim().toLowerCase();
    const filtro = this.filtroJogos();
    return this.jogos().filter((j) => {
      if (termo && !j.nome.toLowerCase().includes(termo) && String(j.appid) !== termo) return false;
      if (filtro === 'a-venda') return j.aVenda;
      if (filtro === 'fora') return !j.aVenda;
      if (filtro === 'sem-chave') return j.aVenda && j.disponiveis === 0;
      if (filtro === 'esperando') return j.esperando > 0;
      return true;
    });
  });

  readonly jogoSelecionado = computed(() => this.jogos().find((j) => j.appid === this.jogoAberto()) ?? null);

  readonly filtrosJogos: { id: FiltroJogos; nome: string }[] = [
    { id: 'todos', nome: 'Todos' },
    { id: 'a-venda', nome: 'À venda' },
    { id: 'sem-chave', nome: 'À venda sem chave' },
    { id: 'esperando', nome: 'Com clientes esperando' },
    { id: 'fora', nome: 'Fora de venda' },
  ];

  // Usuários
  usuarios = signal<AdminUser[]>([]);
  private tokensUsuarios: (string | null)[] = [null];
  paginaUsuarios = signal(0);
  proximoTokenUsuarios = signal<string | null>(null);

  // Auditoria
  auditoria = signal<AuditEntry[]>([]);

  ngOnInit(): void {
    if (isPlatformBrowser(this.platformId)) this.abrirAba('resumo');
  }

  abrirAba(aba: Aba): void {
    this.fecharJanelas();
    this.aba.set(aba);
    this.limparMensagens();
    switch (aba) {
      case 'resumo':
        return this.carregarResumo();
      case 'pedidos':
        this.cursores = [null];
        this.paginaPedidos.set(0);
        return this.carregarPedidos();
      case 'jogos':
        return this.carregarJogos();
      case 'usuarios':
        this.tokensUsuarios = [null];
        this.paginaUsuarios.set(0);
        return this.carregarUsuarios();
      case 'auditoria':
        return this.carregarAuditoria();
    }
  }

  // ---------------------------------------------------------------- Resumo

  carregarResumo(): void {
    this.executar(this.api.obterResumo(), (resumo) => this.resumo.set(resumo));
  }

  // ---------------------------------------------------------------- Pedidos

  carregarPedidos(): void {
    const cursor = this.cursores[this.paginaPedidos()] ?? null;
    this.executar(
      this.api.obterPedidos({ status: this.filtroStatus, busca: this.filtroBusca.trim(), cursor }),
      ({ orders, nextCursor }) => {
        this.pedidos.set(orders);
        this.proximoCursor.set(nextCursor);
      },
    );
  }

  filtrarPedidos(): void {
    this.cursores = [null];
    this.paginaPedidos.set(0);
    this.carregarPedidos();
  }

  paginaSeguintePedidos(): void {
    const proximo = this.proximoCursor();
    if (!proximo) return;
    this.cursores[this.paginaPedidos() + 1] = proximo;
    this.paginaPedidos.update((p) => p + 1);
    this.carregarPedidos();
  }

  paginaAnteriorPedidos(): void {
    if (this.paginaPedidos() === 0) return;
    this.paginaPedidos.update((p) => p - 1);
    this.carregarPedidos();
  }

  abrirPedido(id: string): void {
    this.acaoPendente.set(null);
    this.motivoAcao = '';
    this.executar(this.api.obterPedido(id), ({ order, history }) => {
      this.pedidoDetalhe.set(order);
      this.historicoPedido.set(history);
    });
  }

  /** Esc fecha qualquer janela aberta. */
  fecharJanelas(): void {
    this.fecharPedido();
    this.fecharJogo();
    this.fecharAdicionar();
  }

  fecharPedido(): void {
    this.pedidoDetalhe.set(null);
    this.historicoPedido.set([]);
    this.acaoPendente.set(null);
  }

  pedirMotivo(acao: AcaoComMotivo): void {
    this.acaoPendente.set(acao);
    this.motivoAcao = '';
  }

  confirmarAcaoComMotivo(): void {
    const acao = this.acaoPendente();
    const motivo = this.motivoAcao.trim();
    if (!acao) return;
    if (acao !== 'complete' && motivo.length < 5) {
      this.erro.set('Informe o motivo (mínimo 5 caracteres).');
      return;
    }
    const corpo: AdminOrderAction =
      acao === 'complete' ? { action: 'complete', ...(motivo ? { reason: motivo } : {}) } : { action: acao, reason: motivo };
    this.executarAcao(corpo);
  }

  executarAcao(acao: AdminOrderAction): void {
    const pedido = this.pedidoDetalhe();
    if (!pedido) return;
    this.executar(this.api.executarAcaoPedido(pedido.id, acao), () => {
      this.sucesso.set(`Ação "${this.nomeAcao(acao.action)}" aplicada ao pedido ${pedido.order_number}.`);
      this.acaoPendente.set(null);
      this.abrirPedido(pedido.id);
      this.carregarPedidos();
    });
  }

  nomeAcao(acao: string): string {
    return (
      {
        cancel: 'Cancelar',
        mark_paid: 'Marcar como pago',
        complete: 'Concluir',
        reconcile: 'Conferir no Mercado Pago',
        resend_email: 'Reenviar e-mail',
      } as Record<string, string>
    )[acao] ?? acao;
  }

  podeCancelar(p: AdminOrderDetail): boolean {
    return p.status === 'pending' || p.status === 'payment_pending' || p.status === 'failed';
  }

  podeMarcarPago(p: AdminOrderDetail): boolean {
    return p.status === 'pending' || p.status === 'payment_pending' || p.status === 'failed';
  }

  // ---------------------------------------------------------------- Jogos

  carregarJogos(): void {
    this.executar(forkJoin([this.api.obterProdutos(''), this.api.obterEstoqueChaves()]), ([{ products }, { stock }]) => {
      this.produtos.set(products);
      this.estoque.set(stock);
    });
  }

  filtrarJogos(filtro: FiltroJogos): void {
    this.filtroJogos.set(filtro);
    this.limiteJogos.set(PAGINA_JOGOS);
  }

  buscarJogos(termo: string): void {
    this.buscaJogo.set(termo);
    this.limiteJogos.set(PAGINA_JOGOS);
  }

  mostrarMaisJogos(): void {
    this.limiteJogos.update((n) => n + PAGINA_JOGOS);
  }

  abrirJogo(j: JogoAdmin): void {
    this.limparMensagens();
    this.jogoAberto.set(j.appid);
    this.precoModo = j.precoProprio === null ? 'steam' : 'proprio';
    this.precoTexto = j.precoProprio === null ? '' : (j.precoProprio / 100).toFixed(2).replace('.', ',');
    this.chavesTexto = '';
  }

  fecharJogo(): void {
    this.jogoAberto.set(null);
  }

  /** Coloca à venda / tira de venda. Sem regra ainda, cria uma. */
  alternarVenda(j: JogoAdmin): void {
    const pedido$ = j.regra
      ? j.aVenda
        ? this.api.desativarProduto(j.regra.id)
        : this.api.atualizarProduto(j.regra.id, { active: true })
      : this.api.criarProduto({ steam_app_id: j.appid, name: j.nome, price_cents_override: null, active: false });
    this.executar(pedido$, () => {
      this.sucesso.set(j.aVenda ? `${j.nome} saiu da loja (não aparece mais para o comprador).` : `${j.nome} voltou a ser vendido.`);
      this.carregarJogos();
    });
  }

  salvarPreco(j: JogoAdmin): void {
    let preco: number | null = null;
    if (this.precoModo === 'proprio') {
      preco = centavosDoTexto(this.precoTexto);
      if (preco === null || Number.isNaN(preco)) {
        this.erro.set('Digite o preço, por exemplo 49,90.');
        return;
      }
    }
    const pedido$ = j.regra
      ? this.api.atualizarProduto(j.regra.id, { price_cents_override: preco })
      : this.api.criarProduto({ steam_app_id: j.appid, name: j.nome, price_cents_override: preco, active: true });
    this.executar(pedido$, () => {
      this.sucesso.set(preco === null ? `${j.nome} agora usa o preço da Steam.` : `Preço de ${j.nome}: ${this.moeda(preco)}.`);
      this.carregarJogos();
    });
  }

  /** Quantas chaves de teste o botão "Gerar" coloca no campo. */
  quantidadeChavesTeste = 100;

  /** Preenche o campo com chaves falsas (TESTE-XXXXX-XXXXX-XXXXX) para testes e apresentação. */
  gerarChavesTeste(): void {
    const quantidade = Math.floor(Number(this.quantidadeChavesTeste));
    if (!(quantidade >= 1 && quantidade <= 500)) {
      this.erro.set('Escolha entre 1 e 500 chaves de teste.');
      return;
    }
    const letras = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bloco = () => {
      const bytes = crypto.getRandomValues(new Uint8Array(5));
      return Array.from(bytes, (b) => letras[b % letras.length]).join('');
    };
    this.chavesTexto = Array.from({ length: quantidade }, () => `TESTE-${bloco()}-${bloco()}-${bloco()}`).join('\n');
    this.erro.set(null);
  }

  get quantidadeChavesDigitadas(): number {
    return this.chavesTexto.split(/[\s,;]+/).filter(Boolean).length;
  }

  importarChaves(j: JogoAdmin): void {
    const codigos = this.chavesTexto.split(/[\s,;]+/).map((c) => c.trim()).filter(Boolean);
    if (!codigos.length) {
      this.erro.set('Cole pelo menos uma chave (uma por linha).');
      return;
    }
    if (codigos.length > 500) {
      this.erro.set('Envie no máximo 500 chaves por vez.');
      return;
    }
    this.executar(this.api.importarChaves(String(j.appid), codigos), (r) => {
      const partes = [`${r.imported} chave(s) adicionada(s) a ${j.nome}`];
      if (r.duplicates) partes.push(`${r.duplicates} repetida(s) ignorada(s)`);
      if (r.ordersCompleted) partes.push(`${r.ordersCompleted} pedido(s) que esperavam chave foram entregues`);
      if (r.alertsSent) partes.push(`${r.alertsSent} cliente(s) avisado(s) por e-mail`);
      this.sucesso.set(partes.join('; ') + '.');
      this.chavesTexto = '';
      this.carregarJogos();
    });
  }

  /** Tira todas as chaves disponíveis: o jogo continua na loja, mas como "Esgotado". */
  zerarEstoque(j: JogoAdmin): void {
    if (!confirm(`Zerar o estoque de ${j.nome}? As ${j.disponiveis} chave(s) disponível(is) saem de venda e o jogo aparece como "Esgotado".`)) return;
    this.executar(this.api.zerarEstoque(String(j.appid)), (r) => {
      this.sucesso.set(`Estoque de ${j.nome} zerado: ${r.removed} chave(s) retirada(s). O jogo continua na loja como "Esgotado".`);
      this.carregarJogos();
    });
  }

  abrirAdicionar(): void {
    this.limparMensagens();
    this.adicionando.set(true);
    this.novoJogoTexto = '';
    this.novoJogo.set(null);
    this.novoJogoPreco = '';
  }

  fecharAdicionar(): void {
    this.adicionando.set(false);
  }

  /** Lê o link/número e busca o nome do jogo na Steam. */
  procurarNaSteam(): void {
    const appid = appidDoTexto(this.novoJogoTexto);
    this.novoJogo.set(null);
    if (!appid) {
      this.erro.set('Cole o link da página do jogo na Steam (store.steampowered.com/app/...) ou o número dele.');
      return;
    }
    const existente = this.jogos().find((j) => j.appid === appid);
    if (existente) {
      this.fecharAdicionar();
      this.abrirJogo(existente);
      this.sucesso.set(`${existente.nome} já está na loja. Gerencie ele aqui.`);
      return;
    }
    this.buscandoSteam.set(true);
    this.erro.set(null);
    this.api
      .buscarJogoSteam(appid)
      .pipe(finalize(() => this.buscandoSteam.set(false)))
      .subscribe({
        next: (jogo) =>
          jogo ? this.novoJogo.set({ appid, ...jogo }) : this.erro.set('Não achei esse jogo na Steam. Confira o link.'),
        error: (erro) => this.erro.set(mensagemDeErro(erro, 'Não foi possível consultar a Steam.')),
      });
  }

  confirmarNovoJogo(): void {
    const jogo = this.novoJogo();
    if (!jogo) return;
    const preco = centavosDoTexto(this.novoJogoPreco);
    if (Number.isNaN(preco)) {
      this.erro.set('Preço inválido. Use, por exemplo, 49,90, ou deixe vazio para usar o preço da Steam.');
      return;
    }
    this.executar(
      this.api.criarProduto({ steam_app_id: jogo.appid, name: jogo.nome, price_cents_override: preco, active: true }),
      () => {
        this.fecharAdicionar();
        this.carregarJogos();
        this.jogoAberto.set(jogo.appid);
        this.precoModo = preco === null ? 'steam' : 'proprio';
        this.precoTexto = preco === null ? '' : (preco / 100).toFixed(2).replace('.', ',');
        this.chavesTexto = '';
        this.sucesso.set(`${jogo.nome} foi adicionado. Agora adicione as chaves para ele poder ser vendido.`);
      },
    );
  }

  nomeDoJogo(appid: string | number): string {
    return this.jogos().find((j) => j.appid === Number(appid))?.nome
      ?? CATALOGO.find((j) => String(j.appid) === String(appid))?.nome
      ?? `Jogo ${appid}`;
  }

  // ---------------------------------------------------------------- Usuários

  carregarUsuarios(): void {
    const token = this.tokensUsuarios[this.paginaUsuarios()] ?? null;
    this.executar(this.api.obterUsuarios(token), ({ users, nextPageToken }) => {
      this.usuarios.set(users);
      this.proximoTokenUsuarios.set(nextPageToken);
    });
  }

  paginaSeguinteUsuarios(): void {
    const proximo = this.proximoTokenUsuarios();
    if (!proximo) return;
    this.tokensUsuarios[this.paginaUsuarios() + 1] = proximo;
    this.paginaUsuarios.update((p) => p + 1);
    this.carregarUsuarios();
  }

  paginaAnteriorUsuarios(): void {
    if (this.paginaUsuarios() === 0) return;
    this.paginaUsuarios.update((p) => p - 1);
    this.carregarUsuarios();
  }

  ehEuMesmo(u: AdminUser): boolean {
    return u.id === this.authFacade.usuarioAtual()?.uid;
  }

  alternarRole(u: AdminUser): void {
    const novo = u.role === 'admin' ? 'customer' : 'admin';
    const texto =
      novo === 'admin'
        ? `Dar acesso de administrador para ${u.email ?? u.id}?`
        : `Remover o acesso de administrador de ${u.email ?? u.id}?`;
    if (!confirm(texto)) return;
    this.executar(this.api.atualizarRoleUsuario(u.id, novo), () => {
      this.sucesso.set(`Perfil de ${u.email ?? u.id} alterado para ${novo === 'admin' ? 'administrador' : 'cliente'}.`);
      this.carregarUsuarios();
    });
  }

  // ---------------------------------------------------------------- Auditoria

  carregarAuditoria(): void {
    this.executar(this.api.obterAuditoria(200), ({ entries }) => this.auditoria.set(entries));
  }

  detalhesTexto(e: AuditEntry): string {
    return e.details ? JSON.stringify(e.details) : '';
  }

  // ---------------------------------------------------------------- Auxiliares

  moeda(centavos: number | null | undefined): string {
    return ((centavos ?? 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  dataHora(iso: string | null | undefined): string {
    return iso ? new Date(iso).toLocaleString('pt-BR') : '—';
  }

  nomeStatus(status: string): string {
    return STATUS_NOMES[status as StatusPedido] ?? status;
  }

  sair(): void {
    this.authFacade.sair();
  }

  private limparMensagens(): void {
    this.erro.set(null);
    this.sucesso.set(null);
  }

  /** Roda a chamada mostrando carregamento e, em caso de erro, a mensagem com o id da requisição. */
  private executar<T>(chamada: Observable<T>, aoConcluir: (valor: T) => void): void {
    this.carregando.set(true);
    this.erro.set(null);
    chamada.pipe(finalize(() => this.carregando.set(false))).subscribe({
      next: (valor) => aoConcluir(valor),
      error: (erro: unknown) => {
        const mensagem = mensagemDeErro(erro);
        const requestId = erro instanceof HttpErrorResponse ? erro.headers?.get('x-request-id') : null;
        this.erro.set(requestId ? `${mensagem} (código: ${requestId})` : mensagem);
      },
    });
  }
}
