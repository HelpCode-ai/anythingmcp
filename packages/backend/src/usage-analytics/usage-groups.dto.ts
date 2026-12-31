import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { MAX_IMPORT_CHARS } from './usage-groups';

const EARLIER_MONTHS =
  'Also for all earlier months, instead of from the current calendar month on. Replaces the groups these people had ' +
  'before. Only while user names are on: 409 otherwise. Default false.';

export class UsageGroupDto {
  @ApiProperty({ description: 'At most 80 characters. Upper and lower case count as the same name.', example: 'Sales' })
  @IsString()
  @MaxLength(400)
  name: string;
}

export class AssignUsageGroupDto {
  @ApiProperty({ type: [String], description: 'Ids of members of the workspace, at most 500.' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  userIds: string[];

  @ApiProperty({ type: String, nullable: true, description: 'The group, or `null` for none.' })
  @ValidateIf((o: AssignUsageGroupDto) => o.groupId !== null)
  @IsString()
  @MaxLength(64)
  groupId: string | null;

  @ApiPropertyOptional({ description: EARLIER_MONTHS })
  @IsOptional()
  @IsBoolean()
  earlierMonths?: boolean;
}

export class ImportUsageGroupsDto {
  @ApiProperty({
    description: 'CSV text with two columns, e-mail address and group, separated by commas or semicolons; at most 5,000 rows. An empty group takes the person out of their group.',
    example: 'email,group\nana@example.com,Sales',
  })
  @IsString()
  @MaxLength(MAX_IMPORT_CHARS)
  csv: string;

  @ApiPropertyOptional({ description: 'Default false: only say what the import would change.' })
  @IsOptional()
  @IsBoolean()
  apply?: boolean;

  @ApiPropertyOptional({ description: EARLIER_MONTHS })
  @IsOptional()
  @IsBoolean()
  earlierMonths?: boolean;
}
