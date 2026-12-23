/** Imported by main.ts before any engine module, some of which ask their host as they load. */
import { electronHost } from './electron-host';
import { setHost } from './host';

setHost(electronHost);
