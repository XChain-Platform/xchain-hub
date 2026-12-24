'use strict';

const { expect } = require('chai');
const { validateArchiveRootParams } = require('../../../../../helpers/archive_root_indexer_stub.js');

const ROOT = '5ad0afba3d53524a6bfd6f18afae4be6979198c8c14dd6898f1ebd9ba1f32097';

describe('archive root indexer parameter contract', function () {
    it('rejects the former hub request and accepts the production batch-18 request', function () {
        expect(validateArchiveRootParams({
            network: 'mainnet', batch_seq: 18, row_root: ROOT,
            row_count: 6873, match_count: 0
        })).to.deep.equal({ ok: false, error: 'chain and network are required strings' });
        expect(validateArchiveRootParams({
            chain: 'BTC', network: 'mainnet', block_index: 981282,
            checkpoint_seq: 981288, row_root: ROOT, row_count: 6873, match_count: 0
        })).to.deep.equal({ ok: true });
    });
});
