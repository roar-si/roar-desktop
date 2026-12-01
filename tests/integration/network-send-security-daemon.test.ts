import 'reflect-metadata'
import { describe } from 'vitest'
import { haveGo } from './harness'
import { defineSendSecurityMatrix } from './send-security-matrix'

/**
 * The network_send security matrix with the real `roar-prowl` daemon as the
 * executor: the service connects to the freshly built binary over a real named
 * pipe or Unix socket, captures through the daemon's proxy listener, and every
 * send is planned, approved, token-verified, re-resolved and put on the wire by
 * the daemon. Proxy mode needs no privilege, so this runs on every runner with Go.
 */
describe.skipIf(!haveGo())('the send boundary enforced by the daemon', () => {
  defineSendSecurityMatrix('daemon')
})
