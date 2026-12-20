/**
 * Latch v2 Conversation Hub client (coo:833 Phase C).
 *
 * The fake gateway below is a real loopback HTTP server that serves
 * `/v2/capabilities` and performs the RFC 6455 upgrade for
 * `/v2/sessions/{id}/conversation`, so these tests exercise the production
 * `WebSocket` client — subprotocol token, server-first snapshot, and all —
 * rather than a stubbed transport.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  latchConversationSocketUrl,
  LatchGatewayError,
  parseLatchGatewayCapabilities,
  resolveLatchGatewayCandidates
} from './latch-gateway.ts';
import { LatchSessionCommandError, sendLatchMessage } from './latch-session.ts';
import {
  type GatewaySession,
  SESSION_ID,
  snapshot,
  stateChanged,
  TOKEN,
  withGateway
} from './test-latch-gateway.ts';

test('an idle session accepts the answer', async () => {
  await withGateway(
    {
      onOpen: session => session.send(snapshot({ phase: 'idle', enabled: true })),
      onMessage: (message, session) =>
        session.send({
          type: 'operation_result',
          operationId: message.operationId,
          status: 'accepted',
          itemId: 'item-1',
          reason: null
        })
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-1',
        text: 'ship it',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'accepted');
      assert.equal(outcome.reason, null);
      assert.equal(outcome.operationId, 'req-1');
      assert.deepEqual(gateway.received, [
        {
          type: 'send_message',
          operationEpoch: 'epoch-1',
          operationId: 'req-1',
          text: 'ship it'
        }
      ]);
    }
  );
});

test('a working session is waited out until send becomes enabled', async () => {
  await withGateway(
    {
      onOpen: session => {
        session.send(snapshot({ phase: 'working', enabled: false, reason: 'agent is busy' }));
        setTimeout(() => session.send(stateChanged({ phase: 'idle', enabled: true })), 20);
      },
      onMessage: (message, session) =>
        session.send({
          type: 'operation_result',
          operationId: message.operationId,
          status: 'accepted'
        })
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-2',
        text: 'yes',
        waitForIdleMs: 2_000,
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'accepted');
      assert.equal(gateway.received.length, 1);
    }
  );
});

test('an exited session refuses without sending anything', async () => {
  await withGateway(
    {
      onOpen: session =>
        session.send(
          snapshot({ phase: 'exited', enabled: false, reason: 'the session has exited' })
        )
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-3',
        text: 'too late',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'refused');
      assert.equal(outcome.reason, 'the session has exited');
      assert.deepEqual(gateway.received, []);
    }
  );
});

test('a busy session that never frees up refuses with the gateway reason', async () => {
  await withGateway(
    {
      onOpen: session =>
        session.send(snapshot({ phase: 'working', enabled: false, reason: 'agent is busy' }))
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-4',
        text: 'hello',
        waitForIdleMs: 60,
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'refused');
      assert.equal(outcome.reason, 'agent is busy');
      assert.deepEqual(gateway.received, []);
    }
  );
});

test('an ambiguous result is reported verbatim and never resent', async () => {
  await withGateway(
    {
      onOpen: session => session.send(snapshot({ phase: 'idle', enabled: true })),
      onMessage: (message, session) =>
        session.send({
          type: 'operation_result',
          operationId: message.operationId,
          status: 'ambiguous',
          reason: 'the connector did not confirm'
        })
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-5',
        text: 'maybe',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'ambiguous');
      assert.equal(outcome.reason, 'the connector did not confirm');
      assert.equal(gateway.received.length, 1);
    }
  );
});

test('event-driven observer frames may interleave before the correlated result', async () => {
  await withGateway(
    {
      onOpen: session => session.send(snapshot({ phase: 'idle', enabled: true })),
      onMessage: (message, session) => {
        session.send({
          type: 'items_upserted',
          generation: 'gen-1',
          revision: 5,
          items: [
            {
              id: 'message-1',
              ordinal: 1,
              createdAt: '2026-08-30T00:00:00Z',
              kind: { type: 'message', role: 'assistant', text: 'done', status: 'complete' }
            }
          ]
        });
        session.send(stateChanged({ phase: 'working', enabled: false }));
        session.send({
          type: 'operation_result',
          operationId: message.operationId,
          status: 'accepted'
        });
      }
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-event-driven',
        text: 'continue',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'accepted');
      assert.equal(gateway.received.length, 1);
    }
  );
});

test('a conversation that drops after the send is ambiguous, not refused', async () => {
  await withGateway(
    {
      onOpen: session => session.send(snapshot({ phase: 'idle', enabled: true })),
      onMessage: (_message, session) => session.close()
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-6',
        text: 'dropped',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'ambiguous');
    }
  );
});

test('a gateway error before the send is a command failure', async () => {
  await withGateway(
    {
      onOpen: session =>
        session.send({ type: 'error', code: 'unavailable', message: 'conversation is unavailable' })
    },
    async gateway => {
      await assert.rejects(
        sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-7',
          text: 'hello',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        }),
        (error: unknown) =>
          error instanceof LatchSessionCommandError &&
          error.message === 'conversation is unavailable'
      );
      assert.deepEqual(gateway.received, []);
    }
  );
});

test('a gateway without the conversation endpoint fails before any upgrade', async () => {
  await withGateway({ conversation: false }, async gateway => {
    await assert.rejects(
      sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-8',
        text: 'hello',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      }),
      /does not serve the conversation endpoint/
    );
  });
});

test('a gateway on an unsupported protocol major is refused', async () => {
  await withGateway({ protocolVersion: 3 }, async gateway => {
    await assert.rejects(
      sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-9',
        text: 'hello',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      }),
      /protocolVersion 3 is not supported/
    );
  });
});

test('empty text and a missing operation id are rejected before dialing', async () => {
  await assert.rejects(
    sendLatchMessage({ providerSessionId: SESSION_ID, operationId: 'req-10', text: '   ' }),
    /answer message is required/
  );
  await assert.rejects(
    sendLatchMessage({ providerSessionId: SESSION_ID, operationId: ' ', text: 'hello' }),
    /operation id is required/
  );
});

test('a queued receipt is a delivered answer, not an unconfirmed one', async () => {
  await withGateway(
    {
      onOpen: session => session.send(snapshot({ phase: 'working', enabled: true })),
      onMessage: (message, session) =>
        session.send({
          type: 'operation_result',
          operationId: message.operationId,
          status: 'queued',
          itemId: null,
          reason: null
        })
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-queued',
        text: 'after this turn',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'accepted');
      assert.match(outcome.reason ?? '', /queued/);
    }
  );
});

test('a delivery past its deadline is refused without contacting Latch', async () => {
  await withGateway({}, async gateway => {
    const outcome = await sendLatchMessage({
      providerSessionId: SESSION_ID,
      operationId: 'req-late',
      text: 'stale answer',
      notAfter: new Date(Date.now() - 1_000).toISOString(),
      gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
    });
    assert.equal(outcome.status, 'refused');
    assert.match(outcome.reason ?? '', /deadline/);
    assert.deepEqual(gateway.received, []);
  });
});

function receiptGateway(receipt: string) {
  return {
    onOpen: (session: { send(message: unknown): void }) =>
      session.send(snapshot({ phase: 'idle', enabled: true })),
    onMessage: (message: Record<string, unknown>, session: { send(message: unknown): void }) =>
      session.send({
        type: 'operation_result',
        operationId: message.operationId,
        status: message.type === 'operation_status' ? receipt : 'accepted',
        itemId: null,
        reason: null
      })
  };
}

test('an earlier attempt Latch already delivered is reconciled and nothing is sent', async () => {
  await withGateway(receiptGateway('accepted'), async gateway => {
    const outcome = await sendLatchMessage({
      providerSessionId: SESSION_ID,
      operationId: 'req-1.2',
      previousOperationId: 'req-1',
      text: 'ship it',
      gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
    });
    assert.equal(outcome.status, 'accepted');
    assert.equal(outcome.reconciled, true);
    assert.deepEqual(gateway.received, [{ type: 'operation_status', operationId: 'req-1' }]);
  });
});

test('an earlier attempt still in flight sends nothing and stays ambiguous', async () => {
  await withGateway(receiptGateway('ambiguous'), async gateway => {
    const outcome = await sendLatchMessage({
      providerSessionId: SESSION_ID,
      operationId: 'req-1.2',
      previousOperationId: 'req-1',
      text: 'ship it',
      gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
    });
    assert.equal(outcome.status, 'ambiguous');
    assert.deepEqual(
      gateway.received.map(message => message.type),
      ['operation_status']
    );
  });
});

for (const receipt of ['refused', 'unknown']) {
  test(`an earlier attempt with a ${receipt} receipt lets the new attempt send once`, async () => {
    await withGateway(receiptGateway(receipt), async gateway => {
      const outcome = await sendLatchMessage({
        providerSessionId: SESSION_ID,
        operationId: 'req-1.2',
        previousOperationId: 'req-1',
        text: 'ship it',
        gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
      });
      assert.equal(outcome.status, 'accepted');
      assert.equal(outcome.reconciled, undefined);
      assert.deepEqual(gateway.received, [
        { type: 'operation_status', operationId: 'req-1' },
        { type: 'send_message', operationEpoch: 'epoch-1', operationId: 'req-1.2', text: 'ship it' }
      ]);
    });
  });
}

/**
 * Both handshakes the runner can negotiate. A gateway that advertises
 * `conversationStateOnlySnapshot` is asked for a state-only first snapshot;
 * one without it gets the unchanged standard upgrade. Every delivery rule must
 * hold identically on both.
 */
const HANDSHAKES = [
  {
    name: 'state-only handshake',
    stateOnlySnapshot: true,
    upgrade: `/v2/sessions/${SESSION_ID}/conversation?initialSnapshot=state_only`
  },
  {
    name: 'standard handshake fallback',
    stateOnlySnapshot: false,
    upgrade: `/v2/sessions/${SESSION_ID}/conversation`
  }
] as const;

/** The first snapshot shaped by what the upgrade negotiated. */
function openWith(
  state: { phase: string; enabled: boolean; reason?: string | null },
  operationEpoch = 'epoch-1'
) {
  return (session: GatewaySession) =>
    session.send(snapshot({ ...state, operationEpoch, stateOnly: session.stateOnly }));
}

function resultFor(status: string, reason: string | null = null) {
  return (message: Record<string, unknown>, session: GatewaySession) =>
    session.send({
      type: 'operation_result',
      operationId: message.operationId,
      status: message.type === 'operation_status' ? 'unknown' : status,
      itemId: null,
      reason
    });
}

for (const handshake of HANDSHAKES) {
  test(`${handshake.name}: an accepted answer quotes the snapshot's epoch`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: session => {
          assert.equal(session.stateOnly, handshake.stateOnlySnapshot);
          openWith({ phase: 'idle', enabled: true }, 'epoch-7')(session);
        },
        onMessage: resultFor('accepted')
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs-accepted',
          text: 'ship it',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'accepted');
        assert.equal(outcome.reason, null);
        assert.deepEqual(gateway.upgrades, [handshake.upgrade]);
        assert.deepEqual(gateway.received, [
          {
            type: 'send_message',
            operationEpoch: 'epoch-7',
            operationId: 'req-hs-accepted',
            text: 'ship it'
          }
        ]);
      }
    );
  });

  test(`${handshake.name}: a queued receipt is a delivered answer`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: openWith({ phase: 'working', enabled: true }),
        onMessage: resultFor('queued')
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs-queued',
          text: 'after this turn',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'accepted');
        assert.match(outcome.reason ?? '', /queued/);
        assert.equal(outcome.reconciled, undefined);
        assert.deepEqual(gateway.upgrades, [handshake.upgrade]);
        assert.equal(gateway.received.length, 1);
      }
    );
  });

  test(`${handshake.name}: an ambiguous result is reported and never resent`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: openWith({ phase: 'idle', enabled: true }),
        onMessage: resultFor('ambiguous', 'the connector did not confirm')
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs-ambiguous',
          text: 'maybe',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'ambiguous');
        assert.equal(outcome.reason, 'the connector did not confirm');
        assert.deepEqual(gateway.upgrades, [handshake.upgrade]);
        assert.equal(gateway.received.length, 1);
      }
    );
  });

  test(`${handshake.name}: a send dropped before confirmation is ambiguous, not retried`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: openWith({ phase: 'idle', enabled: true }),
        onMessage: (_message, session) => session.close()
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs-dropped',
          text: 'dropped',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'ambiguous');
        assert.deepEqual(gateway.upgrades, [handshake.upgrade]);
        assert.equal(gateway.received.length, 1);
      }
    );
  });

  test(`${handshake.name}: a refused session sends nothing`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: openWith({ phase: 'exited', enabled: false, reason: 'the session has exited' })
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs-refused',
          text: 'too late',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'refused');
        assert.equal(outcome.reason, 'the session has exited');
        assert.deepEqual(gateway.received, []);
      }
    );
  });

  test(`${handshake.name}: a replaced operation epoch is quoted by the send`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: session => {
          openWith(
            { phase: 'working', enabled: false, reason: 'agent is busy' },
            'epoch-1'
          )(session);
          // The Hub re-bases the subscriber onto a new epoch mid-wait. That
          // snapshot is always the full one: the opt-in shapes only the first.
          setTimeout(
            () =>
              session.send(
                snapshot({
                  phase: 'idle',
                  enabled: true,
                  operationEpoch: 'epoch-2',
                  snapshotReason: 'operation_epoch'
                })
              ),
            20
          );
        },
        onMessage: resultFor('accepted')
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs-epoch',
          text: 'continue',
          waitForIdleMs: 2_000,
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'accepted');
        assert.deepEqual(gateway.received, [
          {
            type: 'send_message',
            operationEpoch: 'epoch-2',
            operationId: 'req-hs-epoch',
            text: 'continue'
          }
        ]);
      }
    );
  });

  test(`${handshake.name}: a stale-epoch refusal is reported and not resent`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: openWith({ phase: 'idle', enabled: true }, 'epoch-old'),
        onMessage: resultFor('refused', 'the operation epoch was replaced')
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs-stale',
          text: 'hello',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'refused');
        assert.equal(outcome.reason, 'the operation epoch was replaced');
        assert.equal(gateway.received.length, 1);
      }
    );
  });

  for (const receipt of ['accepted', 'queued'] as const) {
    test(`${handshake.name}: an earlier ${receipt} attempt suppresses the new send`, async () => {
      await withGateway(
        {
          stateOnlySnapshot: handshake.stateOnlySnapshot,
          onOpen: openWith({ phase: 'idle', enabled: true }),
          onMessage: (message, session) =>
            session.send({
              type: 'operation_result',
              operationId: message.operationId,
              status: message.type === 'operation_status' ? receipt : 'accepted',
              itemId: null,
              reason: null
            })
        },
        async gateway => {
          const outcome = await sendLatchMessage({
            providerSessionId: SESSION_ID,
            operationId: 'req-hs.2',
            previousOperationId: 'req-hs',
            text: 'ship it',
            gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
          });
          assert.equal(outcome.status, 'accepted');
          assert.equal(outcome.reconciled, true);
          assert.deepEqual(gateway.upgrades, [handshake.upgrade]);
          assert.deepEqual(gateway.received, [{ type: 'operation_status', operationId: 'req-hs' }]);
        }
      );
    });
  }

  test(`${handshake.name}: an earlier attempt still in flight sends nothing`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: openWith({ phase: 'idle', enabled: true }),
        onMessage: (message, session) =>
          session.send({
            type: 'operation_result',
            operationId: message.operationId,
            status: 'ambiguous',
            itemId: null,
            reason: null
          })
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs.2',
          previousOperationId: 'req-hs',
          text: 'ship it',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'ambiguous');
        assert.deepEqual(gateway.received, [{ type: 'operation_status', operationId: 'req-hs' }]);
      }
    );
  });

  test(`${handshake.name}: an earlier attempt Latch has no receipt for lets one send go`, async () => {
    await withGateway(
      {
        stateOnlySnapshot: handshake.stateOnlySnapshot,
        onOpen: openWith({ phase: 'idle', enabled: true }, 'epoch-3'),
        onMessage: resultFor('accepted')
      },
      async gateway => {
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-hs.2',
          previousOperationId: 'req-hs',
          text: 'ship it',
          gateway: { baseUrl: gateway.baseUrl, token: gateway.token }
        });
        assert.equal(outcome.status, 'accepted');
        assert.equal(outcome.reconciled, undefined);
        assert.deepEqual(gateway.received, [
          { type: 'operation_status', operationId: 'req-hs' },
          {
            type: 'send_message',
            operationEpoch: 'epoch-3',
            operationId: 'req-hs.2',
            text: 'ship it'
          }
        ]);
      }
    );
  });
}

test('discovery offers the Remote Link gateway and uses the one that answers', async () => {
  await withGateway(
    {
      onOpen: session => session.send(snapshot({ phase: 'idle', enabled: true })),
      onMessage: (message, session) =>
        session.send({
          type: 'operation_result',
          operationId: message.operationId,
          status: 'accepted',
          itemId: null,
          reason: null
        })
    },
    async gateway => {
      const home = mkdtempSync(path.join(tmpdir(), 'ovld-latch-home-'));
      try {
        const runtime = path.join(home, 'remote-access', 'runtime');
        mkdirSync(runtime, { recursive: true });
        writeFileSync(
          path.join(runtime, 'remote-link-gateway-ready.json'),
          JSON.stringify({ formatVersion: 2, url: gateway.baseUrl, protocolVersion: 2 })
        );
        writeFileSync(path.join(runtime, 'remote-link-gateway.token'), `${gateway.token}\n`);
        const env = { LATCH_HOME: home } as NodeJS.ProcessEnv;
        assert.deepEqual(resolveLatchGatewayCandidates({ env }), [
          { baseUrl: gateway.baseUrl, token: gateway.token }
        ]);
        const outcome = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-remote-link',
          text: 'through the supervised gateway',
          env
        });
        assert.equal(outcome.status, 'accepted');

        // A stale standalone token must not mask the gateway that is running.
        writeFileSync(path.join(home, 'serve.token'), 'stale-token\n');
        assert.equal(resolveLatchGatewayCandidates({ env }).length, 2);
        const second = await sendLatchMessage({
          providerSessionId: SESSION_ID,
          operationId: 'req-remote-link-2',
          text: 'still through the supervised gateway',
          env
        });
        assert.equal(second.status, 'accepted');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  );
});

test('a Remote Link readiness document off loopback is never used', () => {
  const files: Record<string, string> = {
    '/h/remote-access/runtime/remote-link-gateway-ready.json': JSON.stringify({
      url: 'http://192.168.1.20:4610'
    }),
    '/h/remote-access/runtime/remote-link-gateway.token': TOKEN
  };
  assert.throws(
    () =>
      resolveLatchGatewayCandidates({
        env: { LATCH_HOME: '/h' } as NodeJS.ProcessEnv,
        fileExists: file => file in files,
        readFile: file => files[file]!
      }),
    /latch serve/
  );
});

test('gateway candidates default to the loopback bind and refuse anything else', () => {
  assert.deepEqual(
    resolveLatchGatewayCandidates({
      env: { LATCH_GATEWAY_TOKEN: TOKEN } as NodeJS.ProcessEnv
    }),
    [{ baseUrl: 'http://127.0.0.1:4610', token: TOKEN }]
  );

  for (const url of ['http://192.168.1.20:4610', 'https://127.0.0.1:4610', 'not a url']) {
    assert.throws(
      () =>
        resolveLatchGatewayCandidates({
          env: { LATCH_GATEWAY_URL: url, LATCH_GATEWAY_TOKEN: TOKEN } as NodeJS.ProcessEnv
        }),
      (error: unknown) => error instanceof LatchGatewayError,
      `expected ${url} to be refused`
    );
  }
  assert.throws(
    () =>
      resolveLatchGatewayCandidates({
        env: {
          LATCH_GATEWAY_URL: 'http://192.168.1.20:4610',
          LATCH_GATEWAY_TOKEN: TOKEN
        } as NodeJS.ProcessEnv
      }),
    (error: unknown) =>
      error instanceof LatchGatewayError && /non-loopback host/.test(error.message)
  );
});

test('an explicit gateway URL and token are the only candidate', () => {
  // A running Remote Link gateway must not be offered alongside an override.
  const files: Record<string, string> = {
    '/h/remote-access/runtime/remote-link-gateway-ready.json': JSON.stringify({
      url: 'http://127.0.0.1:5999'
    }),
    '/h/remote-access/runtime/remote-link-gateway.token': 'remote-link-token',
    '/h/serve.token': 'standalone-token\n',
    '/custom/serve.token': 'file-token\n'
  };
  const fileAccess = {
    fileExists: (file: string) => file in files,
    readFile: (file: string) => files[file]!
  };

  assert.deepEqual(
    resolveLatchGatewayCandidates({
      env: {
        LATCH_HOME: '/h',
        LATCH_GATEWAY_URL: 'http://localhost:4700/ignored/path',
        LATCH_GATEWAY_TOKEN: TOKEN
      } as NodeJS.ProcessEnv,
      ...fileAccess
    }),
    [{ baseUrl: 'http://localhost:4700', token: TOKEN }]
  );
  assert.deepEqual(
    resolveLatchGatewayCandidates({
      env: { LATCH_HOME: '/h', LATCH_GATEWAY_URL: 'http://127.0.0.1:4700' } as NodeJS.ProcessEnv,
      ...fileAccess
    }),
    [{ baseUrl: 'http://127.0.0.1:4700', token: 'standalone-token' }]
  );
  assert.deepEqual(
    resolveLatchGatewayCandidates({
      env: { LATCH_HOME: '/h', LATCH_SERVE_TOKEN_FILE: '/custom/serve.token' } as NodeJS.ProcessEnv,
      ...fileAccess
    }),
    [{ baseUrl: 'http://127.0.0.1:4610', token: 'file-token' }]
  );
});

test('a missing gateway token names the file to create', () => {
  assert.throws(
    () =>
      resolveLatchGatewayCandidates({
        env: { LATCH_HOME: '/nowhere/.latch' } as NodeJS.ProcessEnv,
        fileExists: () => false
      }),
    /latch serve/
  );
  // An explicit token file that is missing is an error, never a fallback.
  assert.throws(
    () =>
      resolveLatchGatewayCandidates({
        env: { LATCH_SERVE_TOKEN_FILE: '/nowhere/serve.token' } as NodeJS.ProcessEnv,
        fileExists: () => false
      }),
    (error: unknown) =>
      error instanceof LatchGatewayError && /\/nowhere\/serve\.token/.test(error.message)
  );
});

test('the conversation socket url is the ws form of the loopback origin', () => {
  assert.equal(
    latchConversationSocketUrl({
      gateway: { baseUrl: 'http://127.0.0.1:4610', token: TOKEN },
      providerSessionId: 'ses_1'
    }),
    'ws://127.0.0.1:4610/v2/sessions/ses_1/conversation'
  );
  assert.equal(
    latchConversationSocketUrl({
      gateway: { baseUrl: 'http://127.0.0.1:4610', token: TOKEN },
      providerSessionId: 'ses_1',
      initialSnapshot: 'full'
    }),
    'ws://127.0.0.1:4610/v2/sessions/ses_1/conversation'
  );
  assert.equal(
    latchConversationSocketUrl({
      gateway: { baseUrl: 'http://127.0.0.1:4610', token: TOKEN },
      providerSessionId: 'ses_1',
      initialSnapshot: 'state_only'
    }),
    'ws://127.0.0.1:4610/v2/sessions/ses_1/conversation?initialSnapshot=state_only'
  );
});

test('the state-only snapshot capability is read only from an explicit true feature', () => {
  const base = {
    protocolVersion: 2,
    productVersion: '1.0.0',
    endpoints: { sessions: true, terminal: true, conversation: true },
    gatewayInstanceId: 'gw-a-b'
  };
  const read = (features?: unknown) =>
    parseLatchGatewayCapabilities(features === undefined ? base : { ...base, features })
      ?.conversationStateOnlySnapshot;
  assert.equal(read({ conversationStateOnlySnapshot: true }), true);
  assert.equal(read({ conversationStateOnlySnapshot: false }), false);
  assert.equal(read({ conversationStateOnlySnapshot: 'true' }), false);
  assert.equal(read({ exclusiveTerminal: true }), false);
  assert.equal(read(), false);
});

test('a capabilities document missing required fields is not accepted', () => {
  assert.equal(parseLatchGatewayCapabilities({ protocolVersion: 2 }), null);
  assert.equal(
    parseLatchGatewayCapabilities({
      protocolVersion: 2,
      productVersion: '1.0.0',
      endpoints: { sessions: true, terminal: true, conversation: true },
      gatewayInstanceId: 'gw-a-b'
    })?.endpoints.preview,
    null
  );
});

/**
 * The Latch gateway speaks plaintext HTTP and its
 * bearer token grants `control`, so this client must only ever dial loopback.
 * A runtime test cannot pin this — the dangerous version works too.
 */
test('the Latch conversation client dials loopback only', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sources = ['latch/gateway.ts', 'latch/conversation.ts'].map(name =>
    readFileSync(path.join(here, name), 'utf8')
  );
  const gatewaySource = sources[0];
  assert.match(gatewaySource, /127\.0\.0\.1/);
  assert.match(gatewaySource, /isLoopbackHostname/);
  for (const source of sources) {
    for (const forbidden of ['0.0.0.0', "'::'", '"::"', 'allow-remote', 'allowRemote']) {
      assert.ok(
        !source.includes(forbidden),
        `a wildcard/remote marker leaked into the Latch conversation client: ${forbidden}`
      );
    }
  }
});

for (const connector of ['claude', 'codex'] as const) {
  for (const phase of [
    'idle',
    'working',
    'awaiting_input',
    'exited',
    'unavailable',
    'unqualified',
    'revoked',
    'question'
  ]) {
    test(`inbox alert: ${connector} ${phase}`, async () => {
      const accepted = phase === 'idle' || phase === 'working';
      await withGateway(
        {
          onOpen: session => {
            const frame = snapshot({
              phase: ['unqualified', 'revoked', 'question'].includes(phase) ? 'working' : phase,
              enabled: true
            });
            session.send({
              ...frame,
              state: {
                ...frame.state,
                connector: { id: connector, version: '1' },
                pendingRequest: phase === 'question' ? 'request' : null,
                hostQueueTiming: phase === 'unqualified' ? undefined : 'afterTurn'
              }
            });
          },
          onMessage: (message, session) => {
            session.send({
              type: 'operation_result',
              operationId: message.operationId,
              status: phase === 'working' ? 'queued' : 'accepted'
            });
          }
        },
        async gateway => {
          const outcome = await sendLatchMessage({
            gateway,
            providerSessionId: SESSION_ID,
            operationId: 'inbox',
            text: 'alert',
            alert: {
              connector,
              authorize: async () => {
                if (phase === 'revoked') throw new Error('revoked');
              }
            }
          });
          assert.deepEqual(
            gateway.received,
            accepted
              ? [
                  {
                    type: 'send_message',
                    operationEpoch: 'epoch-1',
                    operationId: 'inbox',
                    text: 'alert',
                    origin: 'wake_alert'
                  }
                ]
              : []
          );
          assert.equal(outcome.status, accepted ? 'accepted' : 'refused');
          assert.equal(outcome.held, phase === 'working' ? true : undefined);
          if (phase === 'unqualified' && connector === 'codex')
            assert.equal(outcome.pollingOnly, true);
        }
      );
    });
  }
}

test('an approval opening during final authorization prevents the alert', async () => {
  const sent: unknown[] = [];
  await withGateway(
    {
      onOpen: session => {
        session.send(snapshot({ phase: 'idle', enabled: true }));
        session.send(stateChanged({ phase: 'awaiting_input', enabled: true }));
      },
      onMessage: message => sent.push(message)
    },
    async gateway => {
      const outcome = await sendLatchMessage({
        gateway,
        providerSessionId: SESSION_ID,
        operationId: 'inbox',
        text: 'alert',
        alert: {
          connector: 'claude',
          authorize: async () => {
            await new Promise(r => setTimeout(r, 25));
          }
        }
      });
      assert.equal(outcome.status, 'refused');
      assert.deepEqual(sent, []);
    }
  );
});
