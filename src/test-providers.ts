import { EnvironmentProviders, Provider } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { Auth } from '@angular/fire/auth';
import { Firestore } from '@angular/fire/firestore';

/**
 * Providers carregados em todos os testes (`ng test`, opção providersFile do angular.json).
 * Os testes não falam com o Firebase de verdade: o Auth abaixo responde "ninguém logado".
 * Um teste pode sobrescrever qualquer um destes nos seus próprios providers.
 */
const semUsuario = (proximo: (u: null) => void) => {
  proximo(null);
  return () => {};
};

const authFalso = {
  currentUser: null,
  onAuthStateChanged: semUsuario,
  onIdTokenChanged: semUsuario,
  beforeAuthStateChanged: () => () => {},
};

const providers: (Provider | EnvironmentProviders)[] = [
  provideRouter([]),
  provideHttpClient(),
  provideHttpClientTesting(),
  { provide: Auth, useValue: authFalso },
  { provide: Firestore, useValue: {} },
];

export default providers;
