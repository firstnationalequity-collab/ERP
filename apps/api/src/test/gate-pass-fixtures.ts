import type { Express } from 'express';
import request from 'supertest';
import { createTestUser, TEST_PASSWORD } from './factories';

const credentials = new WeakMap<Express, Promise<string>>();

function gateToken(app: Express) {
  let token = credentials.get(app);
  if (!token) {
    token = (async () => {
      await createTestUser({ username: 'fixture.gate', roleCodes: ['GATE_OFFICER'] });
      const login = await request(app).post('/api/v1/core/auth/login').send({ username: 'fixture.gate', password: TEST_PASSWORD });
      if (login.status !== 200) throw new Error(`Gate Officer fixture login failed (${login.status})`);
      return login.body.accessToken as string;
    })();
    credentials.set(app, token);
  }
  return token;
}

export async function recordTestGatePass(app: Express, poId: string, timeIn?: string) {
  return request(app).post('/api/v1/purch/igps').set('Authorization', `Bearer ${await gateToken(app)}`)
    .send({ poId, timeIn, vehicle: 'TEST-TRUCK', driver: 'Test Driver', challanNo: 'Fixture challan', packages: 1 });
}

export async function createGrnThroughGate<T extends { poId: string }>(app: Express, token: string, { poId, ...body }: T) {
  const gate = await recordTestGatePass(app, poId);
  if (gate.status !== 201) throw new Error(`Gate pass fixture for PO ${poId} failed: ${JSON.stringify(gate.body)}`);
  return request(app).post('/api/v1/purch/grns').set('Authorization', `Bearer ${token}`).send({ ...body, igpId: gate.body.id });
}
