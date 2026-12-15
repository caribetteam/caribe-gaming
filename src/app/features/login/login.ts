import { ChangeDetectorRef, Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, FormGroup, Validators, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '../../core/services/auth';

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink],
  templateUrl: './login.html',
  styleUrl: './login.css',
})
export class Login {
  loginForm: FormGroup;
  recuperarForm: FormGroup;

  mensagemErro: string = '';
  mensagemSucesso: string = '';
  carregando: boolean = false;
  modoRecuperacao: boolean = false;
  mostrarSenha = false;

  // O app não usa zone.js: sem isto, a tela não se atualiza quando o Firebase responde
  // (o botão ficava preso em "Entrando..." e o erro nunca aparecia).
  private cdr = inject(ChangeDetectorRef);

  constructor(
    private fb: FormBuilder,
    private authService: AuthService,
    private router: Router,
  ) {
    this.loginForm = this.fb.group({
      email: ['', [Validators.required, Validators.email]],
      senha: ['', [Validators.required, Validators.minLength(6)]],
    });

    this.recuperarForm = this.fb.group({
      email: ['', [Validators.required, Validators.email]],
    });
  }

  onSubmit(): void {
    if (this.loginForm.invalid) {
      this.loginForm.markAllAsTouched();
      return;
    }

    this.carregando = true;
    this.mensagemErro = '';

    const { email, senha } = this.loginForm.value;

    this.authService.login(email, senha).subscribe({
      next: () => {
        this.carregando = false;
        this.router.navigateByUrl(this.destinoAposLogin());
      },
      error: (erro) => {
        this.carregando = false;
        this.mensagemErro = this.traduzirErroLogin(erro?.code);
        console.error(erro);
        this.cdr.markForCheck();
      },
    });
  }

  onGoogleLogin(): void {
    this.carregando = true;
    this.mensagemErro = '';

    this.authService.loginComGoogle().subscribe({
      next: () => {
        this.carregando = false;
        this.router.navigateByUrl(this.destinoAposLogin());
      },
      error: (erro) => {
        this.carregando = false;
        this.mensagemErro = 'Não foi possível entrar com o Google. Tente novamente.';
        console.error(erro);
        this.cdr.markForCheck();
      },
    });
  }

  private traduzirErroLogin(codigo: string | undefined): string {
    switch (codigo) {
      case 'auth/too-many-requests':
        return 'Muitas tentativas seguidas. Aguarde alguns minutos e tente de novo.';
      case 'auth/user-disabled':
        return 'Esta conta está desativada.';
      case 'auth/network-request-failed':
        return 'Sem conexão com o servidor de login. Verifique sua internet.';
      default:
        return 'Email ou senha inválidos. Tente novamente.';
    }
  }

  /** Volta para a página que pediu o login (?returnUrl=/produto/...), só se for interna. */
  private destinoAposLogin(): string {
    const destino = this.router.parseUrl(this.router.url).queryParams['returnUrl'];
    return typeof destino === 'string' && destino.startsWith('/') && !destino.startsWith('//') ? destino : '/';
  }

  abrirRecuperacao(): void {
    this.modoRecuperacao = true;
    this.mensagemErro = '';
    this.mensagemSucesso = '';
    this.recuperarForm.reset();
  }

  voltarParaLogin(): void {
    this.modoRecuperacao = false;
    this.mensagemErro = '';
    this.mensagemSucesso = '';
  }

  onRecuperarSenha(): void {
    if (this.recuperarForm.invalid) {
      this.recuperarForm.markAllAsTouched();
      return;
    }

    this.carregando = true;
    this.mensagemErro = '';
    this.mensagemSucesso = '';

    const { email } = this.recuperarForm.value;

    this.authService.recuperarSenha(email).subscribe({
      next: () => {
        this.carregando = false;
        this.mensagemSucesso = 'Link de recuperação enviado com sucesso! Verifique seu email.';
        this.cdr.markForCheck();
      },
      error: (erro) => {
        this.carregando = false;
        this.mensagemErro =
          'Não foi possível enviar o email de recuperação. Verifique o endereço e tente novamente.';
        console.error(erro);
        this.cdr.markForCheck();
      },
    });
  }
}
