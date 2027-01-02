import { ForbiddenException, Logger } from '@nestjs/common';
import { of } from 'rxjs';
import { PlanEndedException } from '../license/license-guard.service';
import { PlanEndedInterceptor } from './plan-ended.interceptor';

class ConnectorsController {
  create() {}
}

function context(organizationId: string) {
  return {
    getType: () => 'http',
    getClass: () => ConnectorsController,
    getHandler: () => ConnectorsController.prototype.create,
    switchToHttp: () => ({ getRequest: () => ({ user: { organizationId } }) }),
  } as any;
}

describe('PlanEndedInterceptor refusal log', () => {
  afterEach(() => jest.restoreAllMocks());

  it('logs one line with the route and the end of the org id', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const guard = { checkPlanNotEnded: jest.fn().mockRejectedValue(new PlanEndedException()) };
    const interceptor = new PlanEndedInterceptor(guard as any);
    await expect(interceptor.intercept(context('cmorgabc123456'), { handle: () => of(null) })).rejects.toBeInstanceOf(
      PlanEndedException,
    );
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toBe('Plan ended: refused ConnectorsController.create for org …123456');
  });

  it('logs nothing for a call that passes or another refusal', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const passes = new PlanEndedInterceptor({ checkPlanNotEnded: jest.fn().mockResolvedValue(undefined) } as any);
    await passes.intercept(context('cmorgabc123456'), { handle: () => of(null) });
    const other = new PlanEndedInterceptor({
      checkPlanNotEnded: jest.fn().mockRejectedValue(new ForbiddenException('role')),
    } as any);
    await expect(other.intercept(context('cmorgabc123456'), { handle: () => of(null) })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(log).not.toHaveBeenCalled();
  });
});
