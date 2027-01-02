import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { LicenseGuardService, PlanEndedException } from '../license/license-guard.service';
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
  private readonly logger = new Logger(PlanEndedInterceptor.name);

  constructor(private readonly licenseGuard: LicenseGuardService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();
    if (!blockedWhenPlanEnded(context.getClass().name, context.getHandler().name)) return next.handle();
    const organizationId: string | undefined = context.switchToHttp().getRequest()?.user?.organizationId;
    try {
      await this.licenseGuard.checkPlanNotEnded(organizationId);
    } catch (error) {
      // One line per refusal, so the block can be seen working in the logs.
      if (error instanceof PlanEndedException) {
        this.logger.log(`Plan ended: refused ${context.getClass().name}.${context.getHandler().name} for org …${(organizationId ?? '').slice(-6)}`);
      }
      throw error;
    }
    return next.handle();
  }
}
