import { Injectable, Injector, runInInjectionContext } from '@angular/core';
import {
  Auth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  GoogleAuthProvider,
  sendPasswordResetEmail,
  signOut,
  updateProfile,
  user,
} from '@angular/fire/auth';
import { Firestore, doc, docData } from '@angular/fire/firestore';
import { from, Observable, of } from 'rxjs';
import { catchError, distinctUntilChanged, map, shareReplay, switchMap } from 'rxjs/operators';

@Injectable({ providedIn: 'root' })
export class AuthService {
  constructor(
    private auth: Auth,
    private firestore: Firestore,
    private injector: Injector,
  ) {}

  login(email: string, senha: string): Observable<any> {
    return runInInjectionContext(this.injector, () =>
      from(signInWithEmailAndPassword(this.auth, email, senha)),
    );
  }

  loginComGoogle(): Observable<any> {
    return runInInjectionContext(this.injector, () => {
      const provider = new GoogleAuthProvider();
      return from(signInWithPopup(this.auth, provider));
    });
  }

  // Certifique-se de incluir esta função:
  recuperarSenha(email: string): Observable<void> {
    return runInInjectionContext(this.injector, () =>
      from(sendPasswordResetEmail(this.auth, email)),
    );
  }

  registrar(email: string, senha: string, nome: string): Observable<any> {
    return runInInjectionContext(this.injector, () =>
      from(createUserWithEmailAndPassword(this.auth, email, senha)).pipe(
        switchMap((credencial) =>
          runInInjectionContext(this.injector, () =>
            from(updateProfile(credencial.user, { displayName: nome })),
          ),
        ),
      ),
    );
  }

  logout(): Observable<void> {
    return runInInjectionContext(this.injector, () => from(signOut(this.auth)));
  }

  atualizarNomeUsuario(nome: string): Observable<void> {
    return runInInjectionContext(this.injector, () => {
      const usuarioAtual = this.auth.currentUser;
      if (!usuarioAtual) {
        throw new Error('Nenhum usuário autenticado.');
      }
      return from(updateProfile(usuarioAtual, { displayName: nome }));
    });
  }

  get usuarioAtual$() {
    return user(this.auth);
  }

  /**
   * Admin = papel "admin". O site confere em duas fontes:
   *  1) o custom claim "role" do token (gravado pelo backend; não depende do Firestore);
   *  2) se o token não tiver o claim, o documento profiles/{uid} no Firestore.
   * O backend confere de novo em toda rota /api/admin, então isto só decide o que mostrar.
   */
  get ehAdmin$(): Observable<boolean> {
    return this.usuarioAtual$.pipe(
      // user() emite de novo a cada renovação de token; só interessa quando muda a pessoa
      // (sem isso, o getIdTokenResult(true) abaixo renovaria o token em laço)
      distinctUntilChanged((a, b) => a?.uid === b?.uid),
      switchMap((usuario) => {
        if (!usuario) {
          return of(false);
        }
        // true = renova o token, para pegar um claim dado depois do último login
        return from(usuario.getIdTokenResult(true)).pipe(
          catchError((erro) => {
            console.warn('[auth] não foi possível ler o token para checar admin', erro);
            return of(null);
          }),
          switchMap((token) => {
            if (token?.claims['role'] === 'admin') return of(true);
            return runInInjectionContext(this.injector, () =>
              docData(doc(this.firestore, `profiles/${usuario.uid}`)),
            ).pipe(
              map((perfil) => perfil?.['role'] === 'admin'),
              catchError((erro) => {
                console.warn('[auth] não foi possível ler profiles/{uid} para checar admin', erro);
                return of(false);
              }),
            );
          }),
        );
      }),
      distinctUntilChanged(),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
  }

  obterAccessToken(): Promise<string | null> {
    return this.auth.currentUser?.getIdToken() ?? Promise.resolve(null);
  }
}
