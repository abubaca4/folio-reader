import { library } from './library/en';
import { reader } from './reader/en';
import { settings } from './settings/en';
import { shell } from './shell/en';

export const en = {
  ...library,
  ...reader,
  ...settings,
  ...shell,
} as const;

export type TranslationKey = keyof typeof en;
