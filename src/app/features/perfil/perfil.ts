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
  senhaForm: FormGroup;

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

    this.senhaForm = this.fb.group(
      {
        novaSenha: ['', [Validators.required, Validators.minLength(6)]],
        confirmarSenha: ['', [Validators.required]],
      },
      { validators: senhasIguaisValidator },
    );

    effect(() => {
      const usuario = this.authFacade.usuarioAtual();
      if (usuario && !this.perfilForm.dirty) {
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
    if (this.salvandoNome()) {
      return;
    }

    this.limparAvisos();

    const nomeLimpo = String(this.perfilForm.get('nomeUsuario')?.value ?? '').trim();
    this.perfilForm.patchValue({ nomeUsuario: nomeLimpo }, { emitEvent: false });

    if (this.perfilForm.invalid || nomeLimpo.length < 3) {
      this.perfilForm.markAllAsTouched();
      this.mensagemErro.set('O nome de usuário precisa ter no mínimo 3 caracteres.');
      return;
    }

    this.salvandoNome.set(true);

    this.authFacade
      .atualizarNomeUsuario(nomeLimpo)
      .pipe(finalize(() => this.salvandoNome.set(false)))
      .subscribe({
        next: () => {
          this.perfilForm.markAsPristine();
          this.mensagemSucesso.set('Nome de usuário atualizado com sucesso!');
        },
        error: (erro) => {
          console.error('Erro ao atualizar nome:', erro);
          this.mensagemErro.set('Não foi possível salvar o nome. Tente novamente.');
        },
      });
  }

  alterarSenha(): void {
    if (this.salvandoSenha()) {
      return;
    }

    this.limparAvisos();

    if (this.senhaForm.invalid) {
      this.senhaForm.markAllAsTouched();
      if (this.senhaForm.hasError('senhasDiferentes')) {
        this.mensagemErro.set('A confirmação da senha não confere.');
      } else {
        this.mensagemErro.set('A nova senha deve ter no mínimo 6 caracteres.');
      }
      return;
    }

    const { novaSenha } = this.senhaForm.getRawValue();
    const facadeEstendido = this.authFacade as unknown as {
      alterarSenha?: (senha: string) => Observable<unknown>;
    };

    if (typeof facadeEstendido.alterarSenha !== 'function') {
      this.mensagemErro.set('Método alterarSenha ainda não implementado no AuthFacade.');
      return;
    }

    this.salvandoSenha.set(true);

    facadeEstendido
      .alterarSenha(novaSenha)
      .pipe(finalize(() => this.salvandoSenha.set(false)))
      .subscribe({
        next: () => {
          this.senhaForm.reset();
          this.mensagemSucesso.set('Senha alterada com sucesso!');
        },
        error: (erro) => {
          console.error('Erro ao alterar senha:', erro);
          this.mensagemErro.set(
            'Não foi possível alterar a senha. Pode ser necessário fazer login novamente.',
          );
        },
      });
  }

  solicitarConfirmacaoExclusao(): void {
    this.limparAvisos();
    this.confirmandoExclusao.set(true);
  }

  cancelarExclusao(): void {
    this.confirmandoExclusao.set(false);
  }

  apagarConta(): void {
    if (this.excluindoConta()) {
      return;
    }

    this.limparAvisos();

    const facadeEstendido = this.authFacade as unknown as {
      excluirConta?: () => Observable<unknown>;
    };

    const acao$: Observable<unknown> =
      typeof facadeEstendido.excluirConta === 'function'
        ? facadeEstendido.excluirConta()
        : throwError(() => new Error('Método excluirConta ainda não implementado no AuthFacade.'));

    this.excluindoConta.set(true);

    acao$.pipe(finalize(() => this.excluindoConta.set(false))).subscribe({
      next: () => {
        this.confirmandoExclusao.set(false);
        this.router.navigate(['/']);
      },
      error: (erro) => {
        console.error('Erro ao apagar conta:', erro);
        this.mensagemErro.set(erro?.message || 'Não foi possível apagar a conta. Tente novamente.');
      },
    });
  }
}
