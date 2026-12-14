import { Component, OnInit, PLATFORM_ID, inject, signal } from '@angular/core';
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
  AdminProductInput,
  AdminReview,
  AdminSummary,
  AdminUser,
  AuditEntry,
  KeyStock,
} from '../../core/services/admin-data.service';
import { StatusPedido, mensagemDeErro } from '../../core/services/checkout-api.service';
import { CATALOGO } from '../../core/models/jogo';

type Aba = 'resumo' | 'pedidos' | 'catalogo' | 'chaves' | 'usuarios' | 'avaliacoes' | 'auditoria';
type AcaoComMotivo = 'cancel' | 'mark_paid' | 'complete';

interface FormProduto {
  steam_app_id: number | null;
  name: string;
  /** Em reais, como o admin digita. Vazio = usa o preço da Steam. */
  preco: string;
  active: boolean;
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
})
export class Admin implements OnInit {
  authFacade = inject(AuthFacade);
  private api = inject(AdminDataService);
  private platformId = inject(PLATFORM_ID);

  readonly abas: { id: Aba; nome: string }[] = [
    { id: 'resumo', nome: 'Resumo' },
    { id: 'pedidos', nome: 'Pedidos' },
    { id: 'catalogo', nome: 'Catálogo' },
    { id: 'chaves', nome: 'Chaves' },
    { id: 'usuarios', nome: 'Usuários' },
    { id: 'avaliacoes', nome: 'Avaliações' },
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

  // Catálogo
  produtos = signal<AdminProduct[]>([]);
  buscaProduto = '';
  formProduto: FormProduto = this.formProdutoVazio();
  editandoProduto = signal<string | null>(null);

  // Chaves
  estoque = signal<KeyStock[]>([]);
  chavesProduto = '';
  chavesTexto = '';

  // Usuários
  usuarios = signal<AdminUser[]>([]);
  private tokensUsuarios: (string | null)[] = [null];
  paginaUsuarios = signal(0);
  proximoTokenUsuarios = signal<string | null>(null);

  // Avaliações
  avaliacoes = signal<AdminReview[]>([]);
  removendoAvaliacao = signal<string | null>(null);
  motivoRemocao = '';

  // Auditoria
  auditoria = signal<AuditEntry[]>([]);

  ngOnInit(): void {
    if (isPlatformBrowser(this.platformId)) this.abrirAba('resumo');
  }

  abrirAba(aba: Aba): void {
    this.aba.set(aba);
    this.limparMensagens();
    switch (aba) {
      case 'resumo':
        return this.carregarResumo();
      case 'pedidos':
        this.cursores = [null];
        this.paginaPedidos.set(0);
        return this.carregarPedidos();
      case 'catalogo':
        return this.carregarProdutos();
      case 'chaves':
        return this.carregarEstoque();
      case 'usuarios':
        this.tokensUsuarios = [null];
        this.paginaUsuarios.set(0);
        return this.carregarUsuarios();
      case 'avaliacoes':
        return this.carregarAvaliacoes();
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

  // ---------------------------------------------------------------- Catálogo

  carregarProdutos(): void {
    this.executar(this.api.obterProdutos(this.buscaProduto.trim()), ({ products }) => this.produtos.set(products));
  }

  /** Preenche o nome ao digitar o appid de um jogo do catálogo. */
  completarNome(): void {
    const appid = Number(this.formProduto.steam_app_id);
    const jogo = CATALOGO.find((j) => j.appid === appid);
    if (jogo && !this.formProduto.name) this.formProduto.name = jogo.nome;
  }

  editarProduto(p: AdminProduct): void {
    this.editandoProduto.set(p.id);
    this.formProduto = {
      steam_app_id: p.steam_app_id,
      name: p.name,
      preco: p.price_cents_override === null ? '' : (p.price_cents_override / 100).toFixed(2).replace('.', ','),
      active: p.active,
    };
  }

  cancelarEdicao(): void {
    this.editandoProduto.set(null);
    this.formProduto = this.formProdutoVazio();
  }

  salvarProduto(): void {
    const f = this.formProduto;
    const appid = Number(f.steam_app_id);
    if (!Number.isInteger(appid) || appid <= 0) {
      this.erro.set('Informe o appid da Steam (número).');
      return;
    }
    if (!f.name.trim()) {
      this.erro.set('Informe o nome do jogo.');
      return;
    }
    let preco: number | null = null;
    if (f.preco.trim()) {
      const valor = Number(f.preco.replace(/\./g, '').replace(',', '.'));
      if (!Number.isFinite(valor) || valor < 0) {
        this.erro.set('Preço inválido. Use, por exemplo, 49,90 — ou deixe vazio para usar o preço da Steam.');
        return;
      }
      preco = Math.round(valor * 100);
    }

    const dados: AdminProductInput = {
      steam_app_id: appid,
      name: f.name.trim(),
      price_cents_override: preco,
      active: f.active,
    };
    const id = this.editandoProduto();
    const pedido$ = id ? this.api.atualizarProduto(id, dados) : this.api.criarProduto(dados);
    this.executar(pedido$, () => {
      this.sucesso.set(id ? 'Regra do jogo atualizada.' : 'Regra criada para o jogo.');
      this.cancelarEdicao();
      this.carregarProdutos();
    });
  }

  alternarAtivo(p: AdminProduct): void {
    const pedido$ = p.active ? this.api.desativarProduto(p.id) : this.api.atualizarProduto(p.id, { active: true });
    this.executar(pedido$, () => {
      this.sucesso.set(p.active ? `${p.name} ficou indisponível para venda.` : `${p.name} voltou a ser vendido.`);
      this.carregarProdutos();
    });
  }

  // ---------------------------------------------------------------- Chaves

  carregarEstoque(): void {
    this.executar(this.api.obterEstoqueChaves(), ({ stock }) => this.estoque.set(stock));
  }

  nomeDoJogo(appid: string | number): string {
    return CATALOGO.find((j) => String(j.appid) === String(appid))?.nome ?? `App ${appid}`;
  }

  get quantidadeChavesDigitadas(): number {
    return this.chavesTexto.split(/[\s,;]+/).filter(Boolean).length;
  }

  importarChaves(): void {
    const produto = this.chavesProduto.trim();
    const codigos = this.chavesTexto.split(/[\s,;]+/).map((c) => c.trim()).filter(Boolean);
    if (!/^\d{1,10}$/.test(produto)) {
      this.erro.set('Informe o appid do jogo.');
      return;
    }
    if (!codigos.length) {
      this.erro.set('Cole pelo menos uma chave (uma por linha).');
      return;
    }
    if (codigos.length > 500) {
      this.erro.set('Envie no máximo 500 chaves por vez.');
      return;
    }
    this.executar(this.api.importarChaves(produto, codigos), ({ imported, duplicates }) => {
      this.sucesso.set(
        `${imported} chave(s) importada(s) para ${this.nomeDoJogo(produto)}` +
          (duplicates ? `; ${duplicates} repetida(s) ignorada(s).` : '.'),
      );
      this.chavesTexto = '';
      this.carregarEstoque();
    });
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

  // ---------------------------------------------------------------- Avaliações

  carregarAvaliacoes(): void {
    this.executar(this.api.obterAvaliacoes(), ({ reviews }) => this.avaliacoes.set(reviews));
  }

  pedirRemocao(id: string): void {
    this.removendoAvaliacao.set(id);
    this.motivoRemocao = '';
  }

  confirmarRemocao(): void {
    const id = this.removendoAvaliacao();
    if (!id) return;
    if (this.motivoRemocao.trim().length < 5) {
      this.erro.set('Informe o motivo da remoção (mínimo 5 caracteres).');
      return;
    }
    this.executar(this.api.removerAvaliacao(id, this.motivoRemocao.trim()), () => {
      this.sucesso.set('Avaliação removida.');
      this.removendoAvaliacao.set(null);
      this.carregarAvaliacoes();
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

  private formProdutoVazio(): FormProduto {
    return { steam_app_id: null, name: '', preco: '', active: true };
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
