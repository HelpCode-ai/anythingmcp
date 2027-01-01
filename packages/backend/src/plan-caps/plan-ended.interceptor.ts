import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { LicenseGuardService } from '../license/license-guard.service';
import { blockedWhenPlanEnded } from './plan-ended.routes';

/**
 * Cloud: refuses the `blocked` routes of plan-ended.routes.ts once the
 * workspace's trial or plan has ended, with a dashboard session and with a
 * management key alike. Every other route passes after a map lookup, without a
 * database read; self-hosted always passes.
 *
 * An interceptor, like MemberVisibilityInterceptor: it runs after the
 * controller's own guards, so `req.user` is set and a caller without the right
 * role still gets that answer. A plan that cannot be read fails the request.
 */
@Injectable()
export class PlanEndedInterceptor implements NestInterceptor {
  constructor(private readonly licenseGuard: LicenseGuardService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();
    if (!blockedWhenPlanEnded(context.getClass().name, context.getHandler().name)) return next.handle();
    await this.licenseGuard.checkPlanNotEnded(context.switchToHttp().getRequest()?.user?.organizationId);
    return next.handle();
  }
}
