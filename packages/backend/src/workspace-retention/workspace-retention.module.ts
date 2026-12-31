import { Module } from '@nestjs/common';
import { ContractFactsClient } from './contract-facts.client';
import { WorkspaceRetentionService } from './workspace-retention.service';

@Module({ providers: [ContractFactsClient, WorkspaceRetentionService] })
export class WorkspaceRetentionModule {}
