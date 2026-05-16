import { pluginRegistry } from '@darkrideapp/plugin-sdk/react';
import { blipDecoder } from './blip';

pluginRegistry.registerDecoders('blip-decoder', [blipDecoder]);
