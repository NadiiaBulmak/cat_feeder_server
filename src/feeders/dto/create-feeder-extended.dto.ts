import {
  IsEmail,
  IsMACAddress,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { CreateFeederDto } from './create-feeder.dto.js';

export class CreateFeederExtendDto extends CreateFeederDto {
  @IsNotEmpty()
  @IsEmail()
  userEmail: string;

  @IsNotEmpty()
  @IsMACAddress()
  @IsOptional()
  bleMacAddress: string;

  @IsNotEmpty()
  @IsUUID()
  catId: string;
}
