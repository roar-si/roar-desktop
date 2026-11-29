import 'reflect-metadata'
import { defineSendSecurityMatrix } from './send-security-matrix'

/**
 * The network_send security matrix with Roar's own process as the executor:
 * no engine is configured, so the TypeScript service decides and executes every
 * send — the boundary that holds whenever no daemon serves. The same matrix runs
 * against the real daemon in `network-send-security-daemon.test.ts`.
 */
defineSendSecurityMatrix('service')
