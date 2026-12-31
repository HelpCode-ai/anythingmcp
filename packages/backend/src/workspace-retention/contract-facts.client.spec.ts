import axios from 'axios';
import { DeploymentService } from '../common/deployment.service';
import { ContractFactsClient, parseContractFacts } from './contract-facts.client';

jest.mock('axios');
const post = axios.post as jest.Mock;

const answer = {
  organizationId: 'org1',
  payment: null,
  paid: true,
  dpaAccepted: false,
  contractEndedAt: '2026-11-20T10:00:00.000Z',
  licenceExpiresAt: null,
  manualLicence: false,
};
const query = (organizationId = 'org1', emails = ['a@example.com']) => ({ organizationId, licenceKeys: ['K1'], emails });
const client = (cloud = true) => new ContractFactsClient({ isCloud: () => cloud } as DeploymentService);

describe('ContractFactsClient', () => {
  const token = process.env.LICENSE_SERVICE_TOKEN;
  beforeEach(() => {
    post.mockReset();
    process.env.LICENSE_SERVICE_TOKEN = 'test-token';
  });
  afterAll(() => {
    if (token === undefined) delete process.env.LICENSE_SERVICE_TOKEN;
    else process.env.LICENSE_SERVICE_TOKEN = token;
  });

  it('asks with the service token and returns the facts by workspace', async () => {
    post.mockResolvedValue({ data: { workspaces: [answer] } });
    const facts = await client().facts([query()]);
    expect(facts?.get('org1')).toEqual({ ...answer, contractEndedAt: new Date(answer.contractEndedAt) });
    const [url, body, options] = post.mock.calls[0];
    expect(url).toMatch(/\/api\/license\/contract-facts$/);
    expect(body).toEqual({ workspaces: [query()] });
    expect(options.headers).toEqual({ 'x-amcp-service-token': 'test-token' });
  });

  it('gives no answer when the site fails, without a token, and on a self-hosted server', async () => {
    post.mockRejectedValue({ response: { status: 502 } });
    expect(await client().facts([query()])).toBeNull();
    post.mockClear();
    expect(await client(false).facts([query()])).toBeNull();
    delete process.env.LICENSE_SERVICE_TOKEN;
    expect(await client().facts([query()])).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('leaves out a workspace that is too large to ask for, and one that was not asked for', async () => {
    post.mockResolvedValue({ data: { workspaces: [answer, { ...answer, organizationId: 'other' }] } });
    const big = query('big', Array.from({ length: 501 }, (_, i) => `u${i}@example.com`));
    const facts = await client().facts([query(), big]);
    expect(post.mock.calls[0][1]).toEqual({ workspaces: [query()] });
    expect([...facts!.keys()]).toEqual(['org1']);
  });

  it('drops an answer that is not complete', () => {
    expect(parseContractFacts(answer)).not.toBeNull();
    for (const over of [
      { payment: undefined },
      { payment: 'something_new' },
      { paid: undefined },
      { dpaAccepted: 'no' },
      { manualLicence: null },
      { contractEndedAt: undefined },
      { contractEndedAt: 'soon' },
      { licenceExpiresAt: 0 },
    ]) {
      expect(parseContractFacts({ ...answer, ...over })).toBeNull();
    }
    expect(parseContractFacts(null)).toBeNull();
  });
});
