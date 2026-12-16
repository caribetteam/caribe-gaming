import { env } from '../config/env.js';
import { logger, type Logger } from '../lib/logger.js';

/**
 * E-mail com as chaves, enviado pelo backend pela API REST do EmailJS
 * (mesmo template que o site usava). No painel do EmailJS é preciso ligar
 * "Allow EmailJS API for non-browser applications" e, de preferência,
 * usar a chave privada (EMAILJS_PRIVATE_KEY).
 */

export interface OrderEmailItem {
  name: string;
  image_url: string | null;
  quantity: number;
  unit_price_cents: number;
  activation_keys: string[];
}

export interface OrderEmail {
  to: string;
  orderNumber: string;
  totalCents: number;
  items: OrderEmailItem[];
}

export function isEmailConfigured(): boolean {
  const { serviceId, templateId, publicKey } = env.emailjs;
  return Boolean(serviceId && templateId && publicKey);
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

const brl = (cents: number) => `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;

function itemsBlock(items: OrderEmailItem[]): string {
  return items
    .map((item) => {
      const name = escapeHtml(item.name);
      const image = escapeHtml(item.image_url ?? '');
      const keys = item.activation_keys
        .map(
          (key, index) => `
        <p style="margin: 0 0 8px; color: #F1F5F4;">
          Chave ${item.activation_keys.length > 1 ? index + 1 : ''}:
          <strong style="color: #72ecff;">${escapeHtml(key)}</strong>
        </p>`,
        )
        .join('');
      return `
      <div style="background-color: #0b1c30; border: 1px solid #234A67; padding: 20px; border-radius: 8px; margin-bottom: 20px; font-family: Arial, sans-serif;">
        <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse;">
          <tr>
            <td width="38%" valign="top" style="padding-right: 15px;">
              <img src="${image}" alt="${name}" style="width: 100%; max-width: 180px; height: 180px; object-fit: cover; display: block; border-radius: 6px;">
            </td>
            <td valign="top">
              <h2 style="margin: 0 0 12px; color: #F1F5F4; font-size: 20px;">${name}</h2>
              ${keys}
              <p style="color: #F1F5F4;">Quantidade: <strong style="color: #72ecff;">${item.quantity}</strong></p>
              <p style="margin-top: 20px; text-align: right; color: #72ecff; font-size: 20px; font-weight: bold;">
                ${brl(item.unit_price_cents * item.quantity)}
              </p>
            </td>
          </tr>
        </table>
      </div>`;
    })
    .join('');
}

export async function sendOrderEmail(email: OrderEmail, log: Logger = logger): Promise<void> {
  if (!isEmailConfigured()) {
    throw new Error('Envio de e-mail não configurado (EMAILJS_*).');
  }
  const { serviceId, templateId, publicKey, privateKey } = env.emailjs;
  const started = Date.now();

  const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      service_id: serviceId,
      template_id: templateId,
      user_id: publicKey,
      ...(privateKey ? { accessToken: privateKey } : {}),
      template_params: {
        email_cliente: email.to,
        order_number: email.orderNumber,
        bloco_jogo: itemsBlock(email.items),
        Total: brl(email.totalCents),
      },
    }),
  });

  const durationMs = Date.now() - started;
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    log.error('order email failed', { status: response.status, durationMs, body: body.slice(0, 300) });
    throw new Error(`EmailJS recusou o envio (${response.status}).`);
  }
  log.info('order email sent', { orderNumber: email.orderNumber, durationMs });
}

/** Modelo do aviso "voltou ao estoque" configurado (EMAILJS_STOCK_TEMPLATE_ID). */
export function isStockEmailConfigured(): boolean {
  const { serviceId, stockTemplateId, publicKey } = env.emailjs;
  return Boolean(serviceId && stockTemplateId && publicKey);
}

export interface StockAlertEmail {
  to: string;
  gameName: string;
  gameUrl: string;
  imageUrl: string;
}

/** Avisa o cliente que o jogo que ele pediu voltou ao estoque. */
export async function sendStockAlertEmail(email: StockAlertEmail, log: Logger = logger): Promise<void> {
  if (!isStockEmailConfigured()) {
    throw new Error('Aviso de estoque não configurado (EMAILJS_STOCK_TEMPLATE_ID).');
  }
  const { serviceId, stockTemplateId, publicKey, privateKey } = env.emailjs;
  const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      service_id: serviceId,
      template_id: stockTemplateId,
      user_id: publicKey,
      ...(privateKey ? { accessToken: privateKey } : {}),
      template_params: {
        email_cliente: email.to,
        jogo_nome: email.gameName,
        jogo_link: email.gameUrl,
        jogo_imagem: email.imageUrl,
      },
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    log.error('stock alert email failed', { status: response.status, body: body.slice(0, 300) });
    throw new Error(`EmailJS recusou o envio (${response.status}).`);
  }
}
