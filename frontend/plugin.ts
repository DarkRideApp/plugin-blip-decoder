import { pluginRegistry } from '../../../frontend/lib/plugin-registry';
import { blipDecoder } from './blip';

pluginRegistry.registerDecoders('blip-decoder', [blipDecoder]);
