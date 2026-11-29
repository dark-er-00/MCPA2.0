const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');

// The project round trip runs first in the same signed-in browser and database.
exports.verify = async ({fixture, evaluate, command, wait, click, fill, submit, go, login, logout}) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const choose = async (selector, bytes, type, filename) => {
    await evaluate(`(() => {
      const picker = document.querySelector(${JSON.stringify(selector)});
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(${JSON.stringify(bytes.toString('base64'))}), c => c.charCodeAt(0));
      data.items.add(new File([bytes], ${JSON.stringify(filename)}, {type:${JSON.stringify(type)}}));
      picker.files = data.files;
      picker.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
  };
  const checkBytes = async (source, bytes) => {
    const digest = await evaluate(`(async () => {
      const response = await fetch(${source});
      if (!response.ok) throw Error('Attachment download returned ' + response.status);
      const hash = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
      return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
    })()`);
    assert.equal(digest, createHash('sha256').update(bytes).digest('hex'));
  };
  const reload = () => command('Page.reload');
  const scalar = async (sql, args) => (await fixture.db.query(sql, args)).rows[0]?.value;

  await go('tool-profile?record=TOOL-001');
  await wait("document.querySelector('#profileContent [onclick^=editTool]')");
  await click('#profileContent [onclick^=editTool]');
  await choose('#equipmentPhoto', png, 'image/png', 'equipment.png');
  await wait('equipmentPhotoState.file && !equipmentPhotoState.validating');
  await submit('#equipmentForm');
  await wait("!document.querySelector('#equipmentModal').open && document.querySelector('.equipment-profile-photo img')?.naturalWidth===1");
  await reload();
  await wait("document.querySelector('.equipment-profile-photo img')?.naturalWidth===1");
  await checkBytes("document.querySelector('.equipment-profile-photo img').src", png);
  assert.match(await scalar("select image_url as value from equipment where asset_id='TOOL-001'"), /^storage:\/\/equipment-photos\/TOOL-001\//);
  console.log('PASS equipment record and original photo bytes after reload');

  const {jsPDF} = require('jspdf');
  const invoice = new jsPDF();
  invoice.text('Attachment persistence fixture', 10, 10);
  const pdf = Buffer.from(invoice.output('arraybuffer'));
  await go('purchase');
  await wait("document.querySelector('[data-purchase-new]:not(:disabled)')");
  await click('[data-purchase-new]');
  await fill('#purchase-form [name=supplier]', 'Fixture supplier');
  await fill('#purchase-form [name=reference]', 'ATTACHMENT-001');
  await fill('#purchase-form [name=description]', 'Fixture material');
  await fill('#purchase-form [name=unit_price]', '20');
  await choose('#purchase-receipt', pdf, 'application/pdf', 'invoice.pdf');
  await submit('#purchase-form');
  await wait("document.querySelector('#purchase-results').textContent.includes('ATTACHMENT-001') && !document.querySelector('#purchase-dialog').open");
  await reload();
  await wait("document.querySelector('[data-purchase-view]')");
  await click('[data-purchase-view]');
  // Capture the viewer destination so we can compare the PDF bytes in the same tab.
  await evaluate("window.open=()=>({location:{replace(url){window.attachmentReceipt=url}},close(){}})");
  await click('[data-purchase-receipt]');
  await wait('window.attachmentReceipt');
  await checkBytes('window.attachmentReceipt', pdf);
  assert.match(await scalar("select receipt_path as value from mcpa_purchases where reference='ATTACHMENT-001'"), /\.pdf$/);
  console.log('PASS purchase record and original private invoice PDF after reload');
  await click('[data-purchase-close]');

  await go('settings');
  await wait("document.querySelector('#profile-picture-file:not(:disabled)')");
  await choose('#profile-picture-file', png, 'image/png', 'profile.png');
  await submit('#profile-picture-form');
  await wait("document.querySelector('#profile-picture-help').textContent==='Profile picture saved.'");
  await reload();
  await wait("document.querySelector('#profile-picture-preview')?.naturalWidth===1");
  await checkBytes("document.querySelector('#profile-picture-preview').src", png);
  const ownerId = fixture.actors.admin.id;
  const ownPath = await scalar('select object_name as value from mcpa_profile_pictures where profile_id=$1', [ownerId]);
  assert.ok(ownPath.startsWith(ownerId + '/'));
  console.log('PASS profile record and original private picture after reload with draft installed');

  await logout(); await login('sky'); await wait("MCPAAuth.profile?.role==='engineer'");
  await go('return'); await wait("document.querySelector('[data-reference]')");
  await fill('[data-reference]', 'TOOL-002'); await click('[data-add]');
  await wait("document.querySelector('[data-files]')");
  await choose('[data-files]', png, 'image/png', 'return.png');
  await submit('[data-composer]');
  await wait("document.querySelector('[data-history] [data-photo]')");
  await reload(); await wait("document.querySelector('[data-history] [data-photo]')");
  await click('[data-history] [data-photo]');
  await wait("document.querySelector('.b-photo-view img')?.naturalWidth===1");
  await checkBytes("document.querySelector('.b-photo-view img').src", png);
  const path = await evaluate("document.querySelector('[data-history] [data-photo]').dataset.photo");
  assert.ok(await scalar(`select e.movement_id as value from mcpa_b_evidence e
    join equipment t on t.id=e.equipment_id where t.asset_id='TOOL-002' and e.object_name=$1`, [path]));
  console.log('PASS return evidence linked to the correct movement and asset, original bytes after reload');
  await fixture.query(fixture.actors.admin, 'update sites set assigned_engineer_id=$1 where id=$2', [fixture.actors.pau.id,fixture.sites.main]);
  await go('asset-transfer');
  await wait("document.querySelector('[data-reference]')");
  await fill('[data-reference]', 'TOOL-003'); await click('[data-add]');
  await wait("document.querySelector('[data-files]')");
  await fill('[data-composer] [name=recipient]', fixture.actors.pau.id);
  await fill('[data-composer] [name=destination]', fixture.sites.main);
  await choose('[data-files]', png, 'image/png', 'handover.png');
  await submit('[data-composer]'); await wait("document.querySelector('[data-history] [data-photo]')");
  await reload(); await wait("document.querySelector('[data-history] [data-photo]')");
  await click('[data-history] [data-photo]'); await wait("document.querySelector('.b-photo-view img')?.naturalWidth===1");
  await checkBytes("document.querySelector('.b-photo-view img').src", png);
  console.log('PASS transfer evidence reopens from sender history with original bytes');

  await logout(); await login('admin'); await wait("MCPAAuth.profile?.role==='admin'");
  const proposal = await fixture.rpc(fixture.actors.admin, 'mcpa_b_action', {
    p_action:'proposeRetirement', p_operation_id:require('node:crypto').randomUUID(),
    p_payload:{assetId:'TOOL-001', disposition:'disposed', effectiveDate:'2026-10-01', reason:'Synthetic evidence check'}
  });
  await go('asset-retirement-v2?view=history&record=' + proposal.id);
  const dialog = '[data-retirement-dialog][open]';
  await wait(`document.querySelector('${dialog} [data-files]')`);
  await choose(dialog + ' [data-files]', png, 'image/png', 'retirement.png');
  await click(dialog + ' [value=attachRetirementEvidence]');
  await wait(`document.querySelector('${dialog} [data-photo]')`);
  await reload(); await wait(`document.querySelector('${dialog} [data-photo]')`);
  await click(dialog + ' [data-photo]'); await wait("document.querySelector('.b-photo-view img')?.naturalWidth===1");
  await checkBytes("document.querySelector('.b-photo-view img').src", png);
  assert.equal(await scalar("select count(*)::int as value from mcpa_b_evidence where retirement_id=$1", [proposal.id]), 1);
  console.log('PASS retirement evidence attached to its proposal and reopened after reload');
  const buckets = await fixture.db.query('select id from storage.buckets where not public order by id');
  assert.deepEqual(buckets.rows.map(row => row.id), ['equipment-photos','mcpa-movement-evidence-v2','mcpa-profile-photos','project-photos','purchase-receipts']);
};
