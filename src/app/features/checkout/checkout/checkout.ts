import { Component, inject, signal, computed, OnInit, OnDestroy } from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import { PLATFORM_ID } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import {
  AbstractControl,
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';
import { CarrinhoFacade } from '../../../core/facades/carrinho.facade';
import { AuthFacade } from '../../../core/facades/auth.facade';
import {
  CheckoutApiService,
  DadosPagamento,
  MetodoPagamento,
  ModoPagamento,
  PEDIDO_PAGO,
  Pedido,
  mensagemDeErro,
} from '../../../core/services/checkout-api.service';
import {
  FormularioCartao,
  MercadoPagoSdkService,
} from '../../../core/services/mercado-pago-sdk.service';

type Metodo = MetodoPagamento;
type Etapa = 'dados' | 'pix' | 'boleto' | 'cartao';

/** E-mail que aparece no formulário de cartão do Mercado Pago (o pagador é sempre o de teste). */
const EMAIL_PAGADOR_TESTE = 'test_payer@example.com';
/** De quanto em quanto tempo o site pergunta se o Pix/boleto foi pago. */
const INTERVALO_CONSULTA_MS = 5000;

interface BoletoGerado {
  linhaDigitavel: string;
  vencimento: string;
  barras: { w: number; preta: boolean }[];
}

// ---------- utilitários da simulação ----------

function digitosAleatorios(qtd: number): string {
  let s = '';
  for (let i = 0; i < qtd; i++) s += Math.floor(Math.random() * 10);
  return s;
}

// Validade do cartão: MM/AA e ainda não vencido
function validadeCartao(controle: AbstractControl): ValidationErrors | null {
  const valor = String(controle.value ?? '');
  const m = /^(0[1-9]|1[0-2])\/(\d{2})$/.exec(valor);
  if (!m) return { formato: true };
  const mes = Number(m[1]);
  const ano = 2000 + Number(m[2]);
  const primeiroDiaDoMesSeguinte = new Date(ano, mes, 1);
  return primeiroDiaDoMesSeguinte > new Date() ? null : { expirado: true };
}

// CPF/CNPJ: confere os dígitos verificadores (o backend só aceita 11 ou 14 dígitos)
function documentoValido(controle: AbstractControl): ValidationErrors | null {
  const d = String(controle.value ?? '').replace(/\D/g, '');
  const digitosIguais = /^(\d)\1+$/.test(d);
  const dv = (base: string, pesos: number[]) => {
    const soma = pesos.reduce((acc, peso, i) => acc + Number(base[i]) * peso, 0);
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  if (d.length === 11 && !digitosIguais) {
    const d1 = dv(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = dv(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    if (d1 === Number(d[9]) && d2 === Number(d[10])) return null;
  }
  if (d.length === 14 && !digitosIguais) {
    const d1 = dv(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = dv(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    if (d1 === Number(d[12]) && d2 === Number(d[13])) return null;
  }
  return { documento: true };
}

// QR Code apenas visual (não é lido por nenhum app): 3 quadrados de canto + pontos
// gerados a partir do código PIX, para sempre sair igual para o mesmo código.
function gerarPontosQr(semente: string): { x: number; y: number }[] {
  const n = 29;
  let h = 2166136261;
  for (const c of semente) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  if (h === 0) h = 1;
  const aleatorio = () => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return (h >>> 0) / 4294967296;
  };

  const m: boolean[][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => aleatorio() > 0.5),
  );

  const cantos: [number, number][] = [
    [0, 0],
    [n - 7, 0],
    [0, n - 7],
  ];

  for (const [x0, y0] of cantos) {
    // faixa branca em volta do quadrado
    for (let y = y0 - 1; y <= y0 + 7; y++) {
      for (let x = x0 - 1; x <= x0 + 7; x++) {
        if (x >= 0 && y >= 0 && x < n && y < n) m[y][x] = false;
      }
    }
    // quadrado 7x7: borda preta, meio branco, centro 3x3 preto
    for (let dy = 0; dy < 7; dy++) {
      for (let dx = 0; dx < 7; dx++) {
        const borda = dx === 0 || dy === 0 || dx === 6 || dy === 6;
        const centro = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
        m[y0 + dy][x0 + dx] = borda || centro;
      }
    }
  }

  const pontos: { x: number; y: number }[] = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (m[y][x]) pontos.push({ x, y });
    }
  }
  return pontos;
}

function gerarBoleto(total: number, vencimento: Date): BoletoGerado {
  const base = Date.UTC(1997, 9, 7);
  const alvo = Date.UTC(vencimento.getFullYear(), vencimento.getMonth(), vencimento.getDate());
  const fator = String(Math.floor((alvo - base) / 86400000)).padStart(4, '0').slice(-4);
  const valor = String(Math.round(total * 100)).padStart(10, '0').slice(-10);

  const campo1 = '34191' + digitosAleatorios(5);
  const campo2 = digitosAleatorios(11);
  const campo3 = digitosAleatorios(11);
  const dv = digitosAleatorios(1);

  const linhaDigitavel =
    `${campo1.slice(0, 5)}.${campo1.slice(5)} ` +
    `${campo2.slice(0, 5)}.${campo2.slice(5)} ` +
    `${campo3.slice(0, 5)}.${campo3.slice(5)} ` +
    `${dv} ${fator}${valor}`;

  const digitos = (campo1 + campo2 + campo3 + dv + fator + valor).split('').map(Number);
  const barras: { w: number; preta: boolean }[] = [];
  for (const d of digitos) {
    barras.push({ w: (1 + (d % 4)) * 2, preta: true });
    barras.push({ w: (1 + (d % 3)) * 2, preta: false });
  }

  return { linhaDigitavel, vencimento: vencimento.toLocaleDateString('pt-BR'), barras };
}

// Código de barras de boleto (Intercalado 2 de 5, 44 dígitos): N = barra fina, W = grossa.
const PADROES_ITF = ['NNWWN', 'WNNNW', 'NWNNW', 'WWNNN', 'NNWNW', 'WNWNN', 'NWWNN', 'NNNWW', 'WNNWN', 'NWNWN'];

function barrasItf(codigo: string): { w: number; preta: boolean }[] {
  const digitos = codigo.replace(/\D/g, '');
  if (!digitos || digitos.length % 2 !== 0) return [];
  const fina = 1;
  const grossa = 3;
  const barras: { w: number; preta: boolean }[] = [];
  const adicionar = (larguras: number[]) =>
    larguras.forEach((w, i) => barras.push({ w, preta: i % 2 === 0 }));

  adicionar([fina, fina, fina, fina]); // início
  for (let i = 0; i < digitos.length; i += 2) {
    const pretas = PADROES_ITF[Number(digitos[i])];
    const brancas = PADROES_ITF[Number(digitos[i + 1])];
    const par: number[] = [];
    for (let j = 0; j < 5; j++) {
      par.push(pretas[j] === 'W' ? grossa : fina, brancas[j] === 'W' ? grossa : fina);
    }
    adicionar(par);
  }
  adicionar([grossa, fina, fina]); // fim
  return barras;
}

/** 47 dígitos → 00000.00000 00000.000000 00000.000000 0 00000000000000 */
function formatarLinhaDigitavel(linha: string): string {
  const d = linha.replace(/\D/g, '');
  if (d.length !== 47) return linha;
  return (
    `${d.slice(0, 5)}.${d.slice(5, 10)} ${d.slice(10, 15)}.${d.slice(15, 21)} ` +
    `${d.slice(21, 26)}.${d.slice(26, 32)} ${d[32]} ${d.slice(33)}`
  );
}

@Component({
  selector: 'app-checkout',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink],
  templateUrl: './checkout.html',
  styleUrl: './checkout.css',
})
export class Checkout implements OnInit, OnDestroy {
  carrinhoFacade = inject(CarrinhoFacade);
  authFacade = inject(AuthFacade);
  private checkoutApi = inject(CheckoutApiService);
  private activatedRoute = inject(ActivatedRoute);
  private router = inject(Router);
  private platformId = inject(PLATFORM_ID);
  private fb = inject(FormBuilder);
  private mercadoPagoSdk = inject(MercadoPagoSdkService);

  // estado geral
  /** demo: telas simuladas + /demo-pay; mercadopago: Mercado Pago dentro do site (conta de teste). */
  modo = signal<ModoPagamento>('demo');
  /** O backend aceita "simular pagamento" (desligado em produção): mostra os botões de simulação. */
  simulacaoPermitida = signal<boolean>(false);
  /** Public Key do Mercado Pago (vem do backend). */
  private publicKey: string | null = null;

  // Mercado Pago
  /** QR code do Pix / boleto gerados pelo Mercado Pago. */
  dadosMp = signal<DadosPagamento | null>(null);
  /** Boleto do Mercado Pago desenhado aqui (o PDF de teste dele não abre). */
  boletoMp = computed(() => {
    const dados = this.dadosMp();
    if (!dados?.digitable_line) return null;
    return {
      linhaDigitavel: formatarLinhaDigitavel(dados.digitable_line),
      barras: barrasItf(dados.barcode ?? ''),
    };
  });
  /** Formulário de cartão do Mercado Pago ainda carregando. */
  carregandoCartao = signal<boolean>(false);
  private formularioCartao?: FormularioCartao;
  private consulta?: ReturnType<typeof setInterval>;
  readonly cartaoTeste = {
    numero: '5480 8328 0103 3311',
    validade: '11/30',
    cvv: '123',
    titular: 'APRO',
    cpf: '123.456.789-09',
  };
  etapa = signal<Etapa>('dados');
  compraFinalizada = signal<boolean>(false);
  metodoPagamento = signal<Metodo>('pix');
  segurancaAberta = signal<boolean>(false);
  processandoPagamento = signal<boolean>(false);
  erroPagamento = signal<string | null>(null);
  /** Aviso (não é erro): ex. pagamento pendente no Mercado Pago. */
  avisoPagamento = signal<string | null>(null);

  // Endereço só na simulação de cartão e boleto. No Mercado Pago, o site dele coleta o que precisar.
  precisaEndereco = computed(
    () =>
      this.modo() === 'demo' &&
      (this.metodoPagamento() === 'cartao' || this.metodoPagamento() === 'boleto'),
  );
  /** Campos de cartão só aparecem na simulação; no Mercado Pago o cartão é digitado no site dele. */
  mostrarCartao = computed(() => this.modo() === 'demo' && this.metodoPagamento() === 'cartao');

  // pedido criado no backend (preço, status e chaves vêm de lá)
  pedido = signal<Pedido | null>(null);
  totalPedido = computed(() => (this.pedido()?.total_cents ?? 0) / 100);
  chavesPendentes = computed(() => {
    const p = this.pedido();
    return !!p && p.items.some((item) => item.activation_keys.length < item.quantity);
  });

  // PIX
  pixCodigo = signal<string>('');
  qrPontos = signal<{ x: number; y: number }[]>([]);
  segundosRestantes = signal<number>(0);
  tempoFormatado = computed(() => {
    const s = this.segundosRestantes();
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  });

  // Boleto
  boleto = signal<BoletoGerado | null>(null);

  // Cartão
  bandeira = signal<string>('');
  parcelasOpcoes = computed(() => {
    // Depois que o pedido existe, vale o total calculado no backend.
    const total = this.pedido() ? this.totalPedido() : this.carrinhoFacade.total();
    return Array.from({ length: 12 }, (_, i) => ({
      n: i + 1,
      texto: `${i + 1}x de ${this.moeda(total / (i + 1))} sem juros`,
    }));
  });

  // "copiado!" nos botões de copiar
  copiado = signal<'pix' | 'boleto' | null>(null);

  /** Pedido em andamento nesta aba (para não perder ao recarregar e na volta do Mercado Pago). */
  private readonly CHAVE_PEDIDO = 'caribe-pedido-atual';
  /** Mesma chave = mesmo pedido: clique duplo ou repetição não criam pedido em dobro. */
  private chaveIdempotencia = this.novaChave();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private intervalo?: ReturnType<typeof setInterval>;

  // Regex estrita para validação de e-mail
  private emailPattern = '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$';

  formulario: FormGroup = this.fb.group({
    nome: ['', [Validators.required, Validators.minLength(3)]],
    email: ['', [Validators.required, Validators.pattern(this.emailPattern)]],
    documento: ['', [Validators.required, documentoValido]],
    endereco: ['', [Validators.required, Validators.minLength(5)]],
    cartao: this.fb.group({
      numero: ['', [Validators.required, Validators.pattern(/^\d{4} \d{4} \d{4} \d{4}$/)]],
      titular: ['', [Validators.required, Validators.minLength(3)]],
      validade: ['', [Validators.required, validadeCartao]],
      cvv: ['', [Validators.required, Validators.pattern(/^\d{3,4}$/)]],
      parcelas: [1, [Validators.required]],
    }),
  });

  get cartao(): FormGroup {
    return this.formulario.get('cartao') as FormGroup;
  }

  get endereco(): AbstractControl {
    return this.formulario.get('endereco') as AbstractControl;
  }

  ngOnInit(): void {
    // PIX é o método inicial: cartão e endereço ficam desligados (não entram na validação)
    this.cartao.disable();
    this.endereco.disable();

    const usuario = this.authFacade.usuarioAtual();
    if (usuario) {
      if (usuario.displayName) this.formulario.patchValue({ nome: usuario.displayName });
      if (usuario.email) this.formulario.patchValue({ email: usuario.email });
    }

    if (!isPlatformBrowser(this.platformId)) return;

    this.checkoutApi.configPagamento().subscribe({
      next: (config) => {
        // Sem Public Key não há como mostrar o formulário de cartão: fica no modo simulado.
        this.modo.set(config.modo === 'mercadopago' && config.publicKey ? 'mercadopago' : 'demo');
        this.publicKey = config.publicKey;
        this.simulacaoPermitida.set(config.simulacao);
        this.selecionarPagamento(this.metodoPagamento());
      },
      error: () => this.modo.set('demo'),
    });

    this.tratarRetorno();
  }

  ngOnDestroy(): void {
    this.limparTimers();
    this.desmontarCartao();
  }

  // ---------- auxiliares de tela ----------

  moeda(valor: number): string {
    return valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  nomeMetodo(metodo: Metodo): string {
    return { pix: 'PIX', cartao: 'Cartão de crédito', boleto: 'Boleto bancário' }[metodo];
  }

  get rotuloBotao(): string {
    if (this.processandoPagamento()) return 'Processando...';
    if (this.modo() === 'mercadopago' && this.metodoPagamento() === 'cartao') {
      return 'Continuar para os dados do cartão';
    }
    switch (this.metodoPagamento()) {
      case 'pix':
        return 'Gerar QR Code PIX';
      case 'boleto':
        return 'Gerar boleto';
      default:
        return `Pagar ${this.moeda(this.carrinhoFacade.total())}`;
    }
  }

  campoInvalido(caminho: string): boolean {
    const campo = this.formulario.get(caminho);
    return !!(campo && campo.invalid && (campo.dirty || campo.touched));
  }

  selecionarPagamento(metodo: Metodo) {
    this.metodoPagamento.set(metodo);
    this.erroPagamento.set(null);

    if (this.mostrarCartao()) this.cartao.enable();
    else this.cartao.disable();

    if (this.precisaEndereco()) this.endereco.enable();
    else this.endereco.disable();
  }

  toggleSeguranca() {
    this.segurancaAberta.update((v) => !v);
  }

  // ---------- máscaras ----------

  mascararDocumento(evento: Event): void {
    const input = evento.target as HTMLInputElement;
    const d = input.value.replace(/\D/g, '').slice(0, 14);
    let formatado = d;
    if (d.length <= 11) {
      formatado = d
        .replace(/^(\d{3})(\d)/, '$1.$2')
        .replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3')
        .replace(/\.(\d{3})(\d{1,2})$/, '.$1-$2');
    } else {
      formatado = d
        .replace(/^(\d{2})(\d)/, '$1.$2')
        .replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3')
        .replace(/\.(\d{3})(\d)/, '.$1/$2')
        .replace(/(\d{4})(\d{1,2})$/, '$1-$2');
    }
    this.formulario.get('documento')?.setValue(formatado);
  }

  mascararNumero(evento: Event): void {
    const input = evento.target as HTMLInputElement;
    const digitos = input.value.replace(/\D/g, '').slice(0, 16);
    this.cartao.get('numero')?.setValue(digitos.replace(/(.{4})/g, '$1 ').trim());

    if (digitos.startsWith('4')) this.bandeira.set('VISA');
    else if (/^5[1-5]/.test(digitos) || /^2[2-7]/.test(digitos)) this.bandeira.set('MASTERCARD');
    else this.bandeira.set('');
  }

  mascararValidade(evento: Event): void {
    const input = evento.target as HTMLInputElement;
    const d = input.value.replace(/\D/g, '').slice(0, 4);
    this.cartao.get('validade')?.setValue(d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d);
  }

  mascararCvv(evento: Event): void {
    const input = evento.target as HTMLInputElement;
    this.cartao.get('cvv')?.setValue(input.value.replace(/\D/g, '').slice(0, 4));
  }

  maiusculasTitular(evento: Event): void {
    const input = evento.target as HTMLInputElement;
    this.cartao.get('titular')?.setValue(input.value.toUpperCase());
  }

  // ---------- fluxo principal ----------

  /** Cria o pedido no backend (que calcula o preço) e segue para o pagamento. */
  finalizar() {
    if (this.formulario.invalid) {
      this.formulario.markAllAsTouched();
      return;
    }
    if (this.processandoPagamento()) return;

    this.erroPagamento.set(null);
    this.avisoPagamento.set(null);
    this.processandoPagamento.set(true);

    const { nome, email, documento } = this.formulario.getRawValue();
    this.checkoutApi
      .criarPedido(
        this.carrinhoFacade.itens(),
        this.metodoPagamento(),
        { name: String(nome).trim(), email: String(email).trim(), cpfCnpj: String(documento).replace(/\D/g, '') },
        this.chaveIdempotencia,
      )
      .subscribe({
        next: (pedido) => this.seguirComPedido(pedido),
        error: (erro) => {
          this.processandoPagamento.set(false);
          this.erroPagamento.set(mensagemDeErro(erro, 'Não foi possível criar o pedido. Tente novamente.'));
          // O backend respondeu com erro: o pedido não existe ou ficou como falho. A próxima
          // tentativa precisa de outra chave, senão o backend devolveria o mesmo pedido falho.
          // Sem resposta (status 0) o pedido pode ter sido criado: mantém a chave.
          if (!(erro instanceof HttpErrorResponse) || erro.status !== 0) {
            this.chaveIdempotencia = this.novaChave();
          }
        },
      });
  }

  private seguirComPedido(pedido: Pedido): void {
    // Repetição de um pedido que já falhou/foi cancelado: começa outro na próxima tentativa.
    if (pedido.status === 'failed' || pedido.status === 'cancelled') {
      this.processandoPagamento.set(false);
      this.chaveIdempotencia = this.novaChave();
      this.guardarPedido(null);
      this.erroPagamento.set('Não foi possível gerar o pagamento. Tente novamente.');
      return;
    }

    this.pedido.set(pedido);
    this.guardarPedido(pedido.id);

    // pedido grátis (ou já pago): não há o que cobrar
    if (PEDIDO_PAGO.includes(pedido.status)) {
      this.concluirCompra(pedido);
      return;
    }

    if (pedido.payment_mode === 'mercadopago') {
      this.seguirNoMercadoPago(pedido);
      return;
    }

    // modo demo: mostra a tela simulada do método escolhido
    switch (this.metodoPagamento()) {
      case 'pix':
        this.agendar(() => this.iniciarPix(), 600);
        break;
      case 'boleto':
        this.agendar(() => this.iniciarBoleto(), 600);
        break;
      default:
        this.pagarComCartao();
    }
  }

  voltarParaDados(): void {
    // Desistiu deste pagamento: cancela o pedido, para o Pix/boleto antigo não poder mais ser
    // pago (senão o cliente poderia pagar este e o próximo). Sem esperar: a tela volta já.
    const anterior = this.pedido();
    if (anterior && (anterior.status === 'pending' || anterior.status === 'payment_pending')) {
      this.checkoutApi.cancelarPedido(anterior.id).subscribe({ error: () => {} });
    }

    this.limparTimers();
    this.desmontarCartao();
    this.dadosMp.set(null);
    this.processandoPagamento.set(false);
    this.etapa.set('dados');
    this.pedido.set(null);
    // trocar a forma de pagamento gera outro pedido
    this.chaveIdempotencia = this.novaChave();
    this.guardarPedido(null);
  }

  // ---------- Mercado Pago (dentro do site, conta de teste) ----------

  private seguirNoMercadoPago(pedido: Pedido): void {
    this.processandoPagamento.set(false);

    if (pedido.payment_method === 'cartao') {
      this.etapa.set('cartao');
      // espera o Angular desenhar o container antes de montar o formulário
      this.agendar(() => this.montarCartao(pedido), 0);
      return;
    }

    const dados = pedido.payment_data ?? null;
    if (!dados || (pedido.payment_method === 'pix' ? !dados.qr_code : !dados.digitable_line && !dados.ticket_url)) {
      this.erroPagamento.set('O Mercado Pago não gerou o pagamento. Tente novamente.');
      this.voltarParaDadosComErro();
      return;
    }

    this.dadosMp.set(dados);
    if (pedido.payment_method === 'pix') {
      this.pixCodigo.set(dados.qr_code ?? '');
      this.etapa.set('pix');
    } else {
      this.etapa.set('boleto');
    }
    this.acompanharPagamento(pedido.id);
  }

  private async montarCartao(pedido: Pedido): Promise<void> {
    if (!this.publicKey) {
      this.erroPagamento.set('Pagamento com cartão indisponível no momento.');
      return;
    }
    this.desmontarCartao();
    this.carregandoCartao.set(true);
    try {
      this.formularioCartao = await this.mercadoPagoSdk.montarFormularioCartao({
        publicKey: this.publicKey,
        containerId: 'mp-cartao',
        valor: pedido.total_cents / 100,
        emailPagador: EMAIL_PAGADOR_TESTE,
        aoFicarPronto: () => this.carregandoCartao.set(false),
        aoErro: (mensagem) => {
          this.carregandoCartao.set(false);
          this.erroPagamento.set(mensagem);
        },
        aoEnviar: (dados) => this.pagarCartaoMp(pedido.id, dados),
      });
    } catch (erro) {
      this.carregandoCartao.set(false);
      this.erroPagamento.set(
        erro instanceof Error ? erro.message : 'Não foi possível abrir o formulário de cartão.',
      );
    }
  }

  /** Recebe o cartão já tokenizado pelo Mercado Pago e pede ao backend para cobrar. */
  private pagarCartaoMp(
    pedidoId: string,
    dados: { token: string; payment_method_id: string; installments: number },
  ): Promise<void> {
    this.erroPagamento.set(null);
    this.processandoPagamento.set(true);
    return new Promise<void>((resolve, reject) => {
      this.checkoutApi
        .pagarComCartao(pedidoId, {
          token: dados.token,
          paymentMethodId: dados.payment_method_id,
          installments: Number(dados.installments) || 1,
        })
        .subscribe({
          next: (pedido) => {
            this.processandoPagamento.set(false);
            if (PEDIDO_PAGO.includes(pedido.status)) {
              resolve();
              this.concluirCompra(pedido);
            } else {
              this.erroPagamento.set('Pagamento em análise pelo Mercado Pago. Acompanhe em Meus pedidos.');
              reject(new Error('pending'));
            }
          },
          error: (erro) => {
            this.processandoPagamento.set(false);
            this.erroPagamento.set(mensagemDeErro(erro, 'Não foi possível pagar com este cartão.'));
            reject(erro);
          },
        });
    });
  }

  private desmontarCartao(): void {
    try {
      this.formularioCartao?.desmontar();
    } catch {
      /* já removido */
    }
    this.formularioCartao = undefined;
    this.carregandoCartao.set(false);
  }

  /** Pergunta ao backend (que pergunta ao Mercado Pago) se o Pix/boleto já foi pago. */
  private acompanharPagamento(pedidoId: string): void {
    this.pararConsulta();
    this.consulta = setInterval(() => {
      this.checkoutApi.obterPedido(pedidoId).subscribe({
        next: (pedido) => {
          if (PEDIDO_PAGO.includes(pedido.status)) {
            this.concluirCompra(pedido);
          } else if (pedido.status === 'failed' || pedido.status === 'cancelled') {
            this.pedido.set(pedido); // já não está pendente: voltar não precisa cancelar
            this.erroPagamento.set('O pagamento expirou ou foi cancelado. Gere um novo para continuar.');
            this.voltarParaDadosComErro();
          }
        },
        error: () => {
          /* tenta de novo no próximo ciclo */
        },
      });
    }, INTERVALO_CONSULTA_MS);
  }

  private pararConsulta(): void {
    if (this.consulta) {
      clearInterval(this.consulta);
      this.consulta = undefined;
    }
  }

  /** Volta para os dados mantendo a mensagem de erro na tela. */
  private voltarParaDadosComErro(): void {
    const erro = this.erroPagamento();
    this.voltarParaDados();
    this.erroPagamento.set(erro);
  }

  /** Conta de teste: o Pix/boleto de teste não tem como ser pago, então o botão confirma. */
  private simularPagamentoMp(): void {
    const pedido = this.pedido();
    if (!pedido || this.compraFinalizada() || this.processandoPagamento()) return;
    this.erroPagamento.set(null);
    this.processandoPagamento.set(true);
    this.checkoutApi.simularPagamento(pedido.id).subscribe({
      next: (pago) => this.concluirCompra(pago),
      error: (erro) => {
        this.processandoPagamento.set(false);
        this.erroPagamento.set(mensagemDeErro(erro, 'Não foi possível confirmar o pagamento.'));
      },
    });
  }

  // ---------- PIX (simulado) ----------

  private montarPixCopiaECola(valor: number): string {
    const campo = (id: string, conteudo: string) =>
      id + String(conteudo.length).padStart(2, '0') + conteudo;

    const conta = campo('00', 'br.gov.bcb.pix') + campo('01', crypto.randomUUID());
    const corpo =
      campo('00', '01') +
      campo('26', conta) +
      campo('52', '0000') +
      campo('53', '986') +
      campo('54', valor.toFixed(2)) +
      campo('58', 'BR') +
      campo('59', 'CARIBES GAMING') +
      campo('60', 'RIO DE JANEIRO') +
      campo('62', campo('05', '***')) +
      '6304';

    const crcFalso = Math.floor(Math.random() * 0xffff)
      .toString(16)
      .toUpperCase()
      .padStart(4, '0');

    return corpo + crcFalso;
  }

  private iniciarPix(): void {
    const codigo = this.montarPixCopiaECola(this.totalPedido());

    this.pixCodigo.set(codigo);
    this.qrPontos.set(gerarPontosQr(codigo));
    this.segundosRestantes.set(15 * 60);
    this.processandoPagamento.set(false);
    this.etapa.set('pix');

    this.intervalo = setInterval(() => {
      const restante = this.segundosRestantes() - 1;
      this.segundosRestantes.set(restante);

      if (restante <= 0) {
        this.voltarParaDados();
        this.erroPagamento.set('O código PIX expirou. Gere um novo para continuar.');
      }
    }, 1000);

    // "o banco avisou que o PIX caiu"
    this.agendar(() => this.confirmarPagamentoDemo(), 10000);
  }

  simularPagamentoAgora(): void {
    if (this.dadosMp()) {
      this.simularPagamentoMp();
      return;
    }
    this.confirmarPagamentoDemo();
  }

  // ---------- Boleto (simulado) ----------

  private iniciarBoleto(): void {
    const vencimento = new Date();
    vencimento.setDate(vencimento.getDate() + 3);

    this.boleto.set(gerarBoleto(this.totalPedido(), vencimento));
    this.processandoPagamento.set(false);
    this.etapa.set('boleto');
  }

  simularPagamentoBoleto(): void {
    if (this.dadosMp()) {
      this.simularPagamentoMp();
      return;
    }
    if (this.processandoPagamento()) return;
    this.processandoPagamento.set(true);
    this.agendar(() => this.confirmarPagamentoDemo(), 2500);
  }

  // ---------- Cartão (simulado) ----------

  private pagarComCartao(): void {
    const numero = String(this.cartao.get('numero')?.value ?? '').replace(/\s/g, '');

    this.agendar(() => {
      if (numero === '4000000000000002') {
        this.processandoPagamento.set(false);
        this.erroPagamento.set(
          'Cartão recusado pelo banco emissor. Confira os dados ou tente outro cartão.',
        );
        return;
      }
      this.confirmarPagamentoDemo();
    }, 2500);
  }

  /** Simulação aprovada: o backend marca o pedido como pago e libera as chaves. */
  private confirmarPagamentoDemo(): void {
    const pedido = this.pedido();
    if (!pedido || this.compraFinalizada()) return;
    this.limparTimers();
    this.processandoPagamento.set(true);

    this.checkoutApi.pagarDemo(pedido.id).subscribe({
      next: (pago) => this.concluirCompra(pago),
      error: (erro) => {
        this.processandoPagamento.set(false);
        this.erroPagamento.set(mensagemDeErro(erro, 'Não foi possível confirmar o pagamento.'));
      },
    });
  }

  // ---------- volta do Mercado Pago / recarregar a página ----------

  /** /checkout?order=<id>&payment_id=...: o backend confere o pagamento e devolve o pedido. */
  private tratarRetorno(): void {
    const params = this.activatedRoute.snapshot.queryParamMap;
    const pedidoId = params.get('order') ?? sessionStorage.getItem(this.CHAVE_PEDIDO);
    if (!pedidoId) return;

    const paymentId = params.get('payment_id') ?? params.get('collection_id') ?? undefined;
    const voltouDoMercadoPago = params.has('order');
    this.processandoPagamento.set(true);

    this.checkoutApi.obterPedido(pedidoId, paymentId ?? undefined).subscribe({
      next: (pedido) => {
        this.processandoPagamento.set(false);
        this.pedido.set(pedido);

        if (PEDIDO_PAGO.includes(pedido.status)) {
          this.concluirCompra(pedido);
        } else if (pedido.status === 'failed' || pedido.status === 'cancelled') {
          this.guardarPedido(null);
          this.pedido.set(null);
          this.erroPagamento.set('O pagamento não foi aprovado. Você pode tentar de novo.');
        } else if (voltouDoMercadoPago) {
          this.avisoPagamento.set(
            `Pedido ${pedido.order_number}: pagamento em análise. Assim que o Mercado Pago confirmar, ` +
              'as chaves aparecem em Meu perfil → Meus pedidos e chegam por e-mail.',
          );
        } else if (
          pedido.payment_mode === 'mercadopago' &&
          pedido.payment_method !== 'cartao' &&
          pedido.payment_data
        ) {
          // Pix/boleto do Mercado Pago ainda em aberto: mostra de novo o mesmo QR code/boleto
          this.seguirNoMercadoPago(pedido);
        } else {
          // pedido pendente desta aba: começa de novo (outro pedido)
          this.guardarPedido(null);
          this.pedido.set(null);
        }
        if (voltouDoMercadoPago) this.limparQueryString();
      },
      error: (erro) => {
        this.processandoPagamento.set(false);
        this.guardarPedido(null);
        if (voltouDoMercadoPago) {
          this.erroPagamento.set(mensagemDeErro(erro, 'Não foi possível confirmar o status do pagamento.'));
          this.limparQueryString();
        }
      },
    });
  }

  private limparQueryString(): void {
    this.router.navigate([], { relativeTo: this.activatedRoute, queryParams: {}, replaceUrl: true });
  }

  // ---------- conclusão ----------

  async copiar(texto: string, alvo: 'pix' | 'boleto'): Promise<void> {
    try {
      await navigator.clipboard.writeText(texto);
      this.copiado.set(alvo);
      this.agendar(() => this.copiado.set(null), 2500);
    } catch {
      /* sem permissão para copiar: não marca como copiado */
    }
  }

  /** Pagamento aprovado: mostra as chaves que o backend liberou e ESVAZIA O CARRINHO. */
  private concluirCompra(pedido: Pedido): void {
    if (this.compraFinalizada()) return;

    this.limparTimers();
    this.desmontarCartao();
    this.dadosMp.set(null);
    this.pedido.set(pedido);
    this.guardarPedido(null);

    // não guarda nenhum dado do cartão
    this.cartao.reset({ numero: '', titular: '', validade: '', cvv: '', parcelas: 1 });
    this.bandeira.set('');

    this.carrinhoFacade.limparCarrinho();

    this.processandoPagamento.set(false);
    this.etapa.set('dados');
    this.compraFinalizada.set(true);

    // As chaves podem levar um instante (ex.: confirmação pelo webhook): busca de novo uma vez.
    if (this.chavesPendentes()) {
      this.agendar(() => {
        this.checkoutApi.obterPedido(pedido.id).subscribe({
          next: (atualizado) => this.pedido.set(atualizado),
          error: () => {},
        });
      }, 3000);
    }

    if (isPlatformBrowser(this.platformId)) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  async copiarChave(chave: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(chave);
    } catch {}
  }

  // ---------- auxiliares ----------

  private novaChave(): string {
    return typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  private guardarPedido(id: string | null): void {
    if (!isPlatformBrowser(this.platformId)) return;
    if (id) sessionStorage.setItem(this.CHAVE_PEDIDO, id);
    else sessionStorage.removeItem(this.CHAVE_PEDIDO);
  }

  // ---------- timers ----------

  private agendar(fn: () => void, ms: number): void {
    this.timers.push(setTimeout(fn, ms));
  }

  private limparTimers(): void {
    this.timers.forEach((t) => clearTimeout(t));
    this.timers = [];
    if (this.intervalo) {
      clearInterval(this.intervalo);
      this.intervalo = undefined;
    }
    this.pararConsulta();
  }
}
