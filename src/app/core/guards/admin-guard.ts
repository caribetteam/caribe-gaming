import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { map, take } from 'rxjs';
import { AuthService } from '../services/auth';

export const adminGuard: CanActivateFn = () => {
  const authService = inject(AuthService);
  const router = inject(Router);

  return authService.ehAdmin$.pipe(
    take(1),
    map((ehAdmin) => (ehAdmin ? true : router.createUrlTree(['/']))),
  );
};
