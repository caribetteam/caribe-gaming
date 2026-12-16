import { Component, inject, effect, signal, OnInit, PLATFORM_ID } from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import { FormBuilder, FormGroup, Validators, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { AuthFacade } from '../../core/facades/auth.facade';
import { finalize } from 'rxjs';
import {
  CheckoutApiService,
  Pedido,
  StatusPedido,
  mensagemDeErro,
} from '../../core/services/checkout-api.service';

@Component({
  selector: 'app-perfil',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink],
  templateUrl: './perfil.html',
  styleUrl: './perfil.css',
})
export class Perfil implements OnInit {
  authFacade = inject(AuthFacade);
  fb = inject(FormBuilder);
  private checkoutApi = inject(CheckoutApiService);
  private platformId = inject(PLATFORM_ID);

  perfilForm: FormGroup;

  mensagemSucesso = signal('');
  mensagemErro = signal('');
  salvando = signal(false);

  // Meus pedidos
  pedidos = signal<Pedido[]>([]);
  carregandoPedidos = signal(false);
  erroPedidos = signal('');
  pedidoAberto = signal<string | null>(null);
  chaveCopiada = signal<string | null>(null);

  constructor() {
    this.perfilForm = this.fb.group({
      nomeUsuario: ['', [Validators.required, Validators.minLength(3)]],
    });

    effect(() => {
      const usuario = this.authFacade.usuarioAtual();
      if (usuario) {
        this.perfilForm.patchValue({
          nomeUsuario: usuario.displayName || '',
        });
      }
    });
  }

  ngOnInit(): void {
    if (isPlatformBrowser(this.platformId)) this.carregarPedidos();
  }

  carregarPedidos(): void {
    this.carregandoPedidos.set(true);
    this.erroPedidos.set('');
    this.checkoutApi
      .meusPedidos()
      .pipe(finalize(() => this.carregandoPedidos.set(false)))
      .subscribe({
        next: (pedidos) => {
          this.pedidos.set(pedidos);
          // abre o mais recente pago, para as chaves ficarem à vista
          const pago = pedidos.find((p) => p.status === 'paid' || p.status === 'completed');
          if (pago && !this.pedidoAberto()) this.pedidoAberto.set(pago.id);
        },
        error: (erro) => this.erroPedidos.set(mensagemDeErro(erro, 'Não foi possível carregar seus pedidos.')),
      });
  }

  alternarPedido(id: string): void {
    this.pedidoAberto.update((atual) => (atual === id ? null : id));
  }

  async copiarChave(chave: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(chave);
      this.chaveCopiada.set(chave);
      setTimeout(() => this.chaveCopiada.set(null), 2000);
    } catch {}
  }

  moeda(centavos: number): string {
    return (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  data(iso: string): string {
    return new Date(iso).toLocaleDateString('pt-BR');
  }

  nomeStatus(status: StatusPedido): string {
    return {
      pending: 'Criado',
      payment_pending: 'Aguardando pagamento',
      paid: 'Pago',
      completed: 'Concluído',
      failed: 'Pagamento recusado',
      cancelled: 'Cancelado',
    }[status];
  }

  salvar(): void {
    if (this.perfilForm.invalid) {
      this.perfilForm.markAllAsTouched();
      return;
    }

    this.salvando.set(true);
    this.mensagemSucesso.set('');
    this.mensagemErro.set('');

    const { nomeUsuario } = this.perfilForm.value;

    this.authFacade
      .atualizarNomeUsuario(nomeUsuario)
      .pipe(finalize(() => this.salvando.set(false)))
      .subscribe({
        next: () => {
          this.mensagemSucesso.set('Nome de usuário atualizado com sucesso!');
        },
        error: (erro) => {
          console.error('Erro ao atualizar nome:', erro);
          this.mensagemErro.set('Não foi possível salvar. Tente novamente.');
        },
      });
  }
}
