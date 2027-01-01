import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export const USAGE_REPORT_VIEWS = ['person', 'connector', 'group', 'detail'] as const;
export type UsageReportView = (typeof USAGE_REPORT_VIEWS)[number];

/** `a,b` or a repeated parameter; an empty value is no filter. */
const ids = ({ value }: { value: unknown }): unknown =>
  value === undefined
    ? undefined
    : (Array.isArray(value) ? value : [value]).flatMap((v) => (typeof v === 'string' ? v.split(',') : [v])).filter((v) => v !== '');

export class UsageReportPeriodDto {
  @ApiPropertyOptional({ description: 'First day, UTC. Default: 30 days ending on `to`.', example: '2026-11-01' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be a date such as 2026-01-31' })
  from?: string;

  @ApiPropertyOptional({ description: 'Last day, included, UTC. Default: today. At most 366 days.', example: '2026-11-30' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be a date such as 2026-01-31' })
  to?: string;
}

export class UsageReportFilterDto extends UsageReportPeriodDto {
  @ApiPropertyOptional({
    enum: USAGE_REPORT_VIEWS,
    description:
      'One row per person, per connector, per group of people, or per day, person and connector (`detail`). Default `person`. ' +
      'While user names are off, `group` is there only for months from which on the workspace reports by group (`split`).',
  })
  @IsOptional()
  @IsIn(USAGE_REPORT_VIEWS as unknown as string[])
  view?: UsageReportView;

  @ApiPropertyOptional({ type: String, description: 'Only these people: user ids, comma-separated, at most 100. Refused while user names are off.' })
  @IsOptional()
  @Transform(ids)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  people?: string[];

  @ApiPropertyOptional({ type: String, description: 'Only these connectors: ids, comma-separated, at most 100.' })
  @IsOptional()
  @Transform(ids)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  connectors?: string[];

  @ApiPropertyOptional({
    type: String,
    description: 'Only the calls people made while in these groups: ids, comma-separated, at most 100; `none` for people without a group. Refused while user names are off.',
  })
  @IsOptional()
  @Transform(ids)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  groups?: string[];
}

export class UsageReportQueryDto extends UsageReportFilterDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 200, description: 'Rows per page (default 50).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional({ minimum: 0, description: 'Rows to skip.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  offset?: number;
}

export class UsageReportExportDto extends UsageReportFilterDto {
  @ApiPropertyOptional({
    enum: ['comma', 'semicolon'],
    description: 'Column separator. Excel opens `semicolon` files in columns where the decimal sign is a comma. Default `comma`.',
  })
  @IsOptional()
  @IsIn(['comma', 'semicolon'])
  separator?: 'comma' | 'semicolon';
}
