// Every chat platform, each one adapter under `chat/<id>/`, as providers of the `chat` and `whatsapp` drivers.
import { chatProvider, type ChatPlatform } from './adapter.ts';
import { kapso } from './kapso/index.ts';
import { wecom } from './wecom/index.ts';
import { weixin } from './weixin/index.ts';
import { whatsappCloud } from './whatsapp-cloud/index.ts';

export const PLATFORMS: readonly ChatPlatform[] = [kapso, wecom, weixin, whatsappCloud];
export const chatProviders = () => PLATFORMS.map(chatProvider);
