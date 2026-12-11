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
import { catchError, map, switchMap } from 'rxjs/operators';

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

  /** Admin = documento profiles/{uid} com role 'admin' (gravado só pelo backend/console). */
  get ehAdmin$(): Observable<boolean> {
    return this.usuarioAtual$.pipe(
      switchMap((usuario) => {
        if (!usuario) {
          return of(false);
        }
        return runInInjectionContext(this.injector, () =>
          docData(doc(this.firestore, `profiles/${usuario.uid}`)),
        ).pipe(
          map((perfil) => perfil?.['role'] === 'admin'),
          catchError(() => of(false)),
        );
      }),
    );
  }

  obterAccessToken(): Promise<string | null> {
    return this.auth.currentUser?.getIdToken() ?? Promise.resolve(null);
  }
}
