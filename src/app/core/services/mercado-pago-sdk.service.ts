import { Injectable } from '@angular/core';

/** O que o formulário de cartão do Mercado Pago (Card Payment Brick) devolve ao enviar. */
export interface DadosCartaoBrick {
  token: string;
  payment_method_id: string;
  installments: number;
  issuer_id?: string;
}

export interface FormularioCartao {
  /** Remove o formulário da página. */
  desmontar(): void;
}

interface BrickController {
  unmount(): void;
}

interface MercadoPagoSdk {
  bricks(): {
    create(tipo: 'cardPayment', containerId: string, opcoes: unknown): Promise<BrickController>;
  };
}

declare global {
  interface Window {
    MercadoPago?: new (publicKey: string, opcoes?: { locale?: string }) => MercadoPagoSdk;
  }
}

const SDK_URL = 'https://sdk.mercadopago.com/js/v2';

/**
 * Formulário de cartão do Mercado Pago dentro do site (Checkout Transparente).
 * O número do cartão é digitado num campo seguro do Mercado Pago e vira um token:
 * nem o site nem o backend veem o cartão.
 */
@Injectable({ providedIn: 'root' })
export class MercadoPagoSdkService {
  private carregando?: Promise<void>;

  private carregarSdk(): Promise<void> {
    if (window.MercadoPago) return Promise.resolve();
    this.carregando ??= new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = SDK_URL;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        this.carregando = undefined;
        script.remove();
        reject(new Error('Não foi possível carregar o Mercado Pago.'));
      };
      document.head.appendChild(script);
    });
    return this.carregando;
  }

  /**
   * Monta o formulário no elemento `containerId`. `aoEnviar` recebe o cartão tokenizado e
   * deve rejeitar a promessa se o pagamento falhar (o formulário volta a ficar editável).
   */
  async montarFormularioCartao(opcoes: {
    publicKey: string;
    containerId: string;
    valor: number;
    /** E-mail mostrado no formulário. Não é o do cliente: o pagador real é o de teste. */
    emailPagador: string;
    aoEnviar: (dados: DadosCartaoBrick) => Promise<void>;
    aoFicarPronto?: () => void;
    aoErro?: (mensagem: string) => void;
  }): Promise<FormularioCartao> {
    await this.carregarSdk();
    const MercadoPago = window.MercadoPago;
    if (!MercadoPago) throw new Error('Não foi possível carregar o Mercado Pago.');

    const mp = new MercadoPago(opcoes.publicKey, { locale: 'pt-BR' });
    const controller = await mp.bricks().create('cardPayment', opcoes.containerId, {
      initialization: {
        amount: opcoes.valor,
        payer: { email: opcoes.emailPagador },
      },
      customization: {
        paymentMethods: { maxInstallments: 12 },
        visual: {
          style: {
            theme: 'dark',
            customVariables: {
              baseColor: '#3bafd4',
              formBackgroundColor: '#0b1425',
            },
          },
        },
      },
      callbacks: {
        onReady: () => opcoes.aoFicarPronto?.(),
        onSubmit: (dados: DadosCartaoBrick) => opcoes.aoEnviar(dados),
        // Erros "non_critical" são validações que o próprio formulário já mostra no campo.
        onError: (erro: { type?: string; message?: string } | undefined) => {
          if (erro?.type === 'critical') {
            opcoes.aoErro?.(erro.message ?? 'Erro no formulário de cartão do Mercado Pago.');
          }
        },
      },
    });

    return { desmontar: () => controller.unmount() };
  }
}
