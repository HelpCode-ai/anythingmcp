import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { AdsActivationService } from './ads-activation.service';
import { AdsSignupService } from './ads-signup.service';
import { FirstSuccessService } from './first-success.service';
import { AuditController } from './audit.controller';
import { SecurityEventService } from './security-event.service';
import { SecurityEventRetentionService } from './security-event-retention.service';
import { ProductEventService } from './product-event.service';
import { ProductEventController } from './product-event.controller';
import { SignupAttributionController } from './signup-attribution.controller';
import { AlertsModule } from '../alerts/alerts.module';
// MemberVisibilityModule, never SettingsModule: the File Search worker loads
// SettingsModule without RolesModule / AuditModule.
import { MemberVisibilityModule } from '../settings/member-visibility.module';

@Global()
@Module({
  imports: [AlertsModule, MemberVisibilityModule],
  controllers: [AuditController, ProductEventController, SignupAttributionController],
  providers: [
    AuditService,
    SecurityEventService,
    SecurityEventRetentionService,
    ProductEventService,
    AdsActivationService,
    AdsSignupService,
    FirstSuccessService,
  ],
  exports: [AuditService, SecurityEventService, ProductEventService, AdsSignupService],
})
export class AuditModule {}
