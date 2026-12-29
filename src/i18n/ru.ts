import type { TranslationKey } from './en';
import { library } from './library/ru';
import { reader } from './reader/ru';
import { settings } from './settings/ru';
import { shell } from './shell/ru';

export const ru: Record<TranslationKey, string> = {
  ...library,
  ...reader,
  ...settings,
  ...shell,
};
