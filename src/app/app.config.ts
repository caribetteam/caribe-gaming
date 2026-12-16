
import {
  ApplicationConfig,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
} from '@angular/core';

import {
  provideHttpClient,
  withInterceptors,
} from '@angular/common/http';

import {
  provideRouter,
  withInMemoryScrolling,
} from '@angular/router';

import {
  provideFirebaseApp,
  initializeApp,
} from '@angular/fire/app';

import {
  provideAuth,
  getAuth,
} from '@angular/fire/auth';

import {
  provideFirestore,
  getFirestore,
} from '@angular/fire/firestore';

import { provideClientHydration } from '@angular/platform-browser';

import { environment } from '../environments/environment';
import { routes } from './app.routes';

import {
  backendAuthInterceptor,
} from './core/interceptors/backend-auth.interceptor';
import { carregarJogosDoAdmin } from './core/services/catalogo-admin';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),

    provideRouter(
      routes,
      withInMemoryScrolling({
        scrollPositionRestoration: 'top',
        anchorScrolling: 'enabled',
      }),
    ),

    provideClientHydration(),

    // Registra o interceptor de autenticação do backend
    provideHttpClient(
      withInterceptors([backendAuthInterceptor]),
    ),

    provideFirebaseApp(() => initializeApp(environment.firebase)),

    provideAuth(() => getAuth()),

    provideFirestore(() => getFirestore()),

    // Coloca na vitrine os jogos cadastrados no admin (além da lista fixa do CATALOGO)
    provideAppInitializer(carregarJogosDoAdmin),
  ],
};
