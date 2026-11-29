const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {read: readFixtureFile} = require('./project-construction-fixture.cjs');

exports.verify = async ({fixture, evaluate, command, wait, click, fill, go}) => {
  const {actors} = fixture;
  const name = 'Project photo round trip';
  const choose = async filename => {
    await evaluate(`(async () => {
      const bytes = await (await fetch('/assets/images/login-slideshow/' + ${JSON.stringify(filename)})).blob();
      const files = new DataTransfer();
      files.items.add(new File([bytes], ${JSON.stringify(filename)}, {type: bytes.type}));
      const picker = document.querySelector('#site-photo');
      picker.files = files.files;
      picker.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await wait("document.querySelector('#site-photo-status').textContent.startsWith('Selected ')");
  };
  const save = () => click('#sites-form [type=submit]');
  const saved = () => wait("!document.querySelector('#sites-dialog').open");
  const read = async () => (await fixture.query(actors.admin, 'select * from sites where name=$1', [name])).rows;
  const canRead = async (actor, path) => (await fixture.query(actor,
    "select name from storage.objects where bucket_id='project-photos' and name=$1", [path])).rows.length === 1;
  const legacy = (await fixture.query(actors.admin, `insert into sites(name,location,assigned_engineer)
    values('Legacy photo fixture','Fixture location','Existing engineer') returning id,project_version`)).rows[0];
  await go('sites');
  const legacyCard = `.site-card[data-id="${legacy.id}"]`;
  await wait(`document.querySelector('${legacyCard}')`);
  await click(legacyCard);
  await wait("document.querySelector('#screen-site-detail.active') && !MCPANavigation.restoring");
  await click('[data-action=edit-site]');
  assert.equal(await evaluate("document.querySelector('#site-engineer').value"), 'legacy');
  await choose('project-1.png');
  await save();
  await wait("document.querySelector('#sites-form-error').textContent.includes('project photos migration')");
  assert.equal(await evaluate("document.querySelector('#site-photo').files[0]?.name"), 'project-1.png');
  assert.equal((await fixture.query(actors.admin,'select project_version from sites where id=$1',[legacy.id])).rows[0].project_version, legacy.project_version);
  // Install the missing migration in this disposable database with the dialog still open.
  await fixture.db.exec(readFixtureFile('supabase/migrations/202611290001_project_photos.sql'));
  await save(); await saved();
  const row = (await fixture.query(actors.admin,'select assigned_engineer,assigned_engineer_id,project_photo_path from sites where id=$1',[legacy.id])).rows[0];
  assert.equal(row.assigned_engineer, 'Existing engineer');
  assert.equal(row.assigned_engineer_id, null);
  assert.ok(row.project_photo_path.startsWith(legacy.id + '/') && row.project_photo_path.endsWith('.png'));
  await go('sites');
  await command('Page.reload');
  await wait(`document.querySelector('${legacyCard} img')?.naturalWidth>0`);
  console.log('PASS missing photo migration, PNG retry from the same edit form, existing assignment preserved and photo reloaded');
  await wait("document.querySelector('.site-card')");
  await click('#screen-sites [data-action=add-site]');
  await fill('#site-name', name);
  await fill('#site-location', 'Fixture location');
  await fill('#site-profession', 'engineer');
  await fill('#site-engineer', actors.sky.id);
  await choose('project-1.webp');
  await evaluate('window.__failUpload=true');
  await save();
  await wait("document.querySelector('#sites-form-error').textContent.includes('Retry saving')");
  assert.equal((await read()).length, 0);
  await evaluate('window.__failUpload=false');
  await save();
  await saved();
  const [created] = await read();
  assert.ok(created.project_photo_path.startsWith(created.id + '/'));
  const card = `.site-card[data-id="${created.id}"]`;
  const imageReady = `document.querySelector('${card} img')?.naturalWidth>0`;
  await command('Page.reload');
  await wait(imageReady);
  const bytesEqual = file => evaluate(`(async () => {
    const get = async url => new Uint8Array(await (await fetch(url)).arrayBuffer());
    const actual = await get(document.querySelector('${card} img').src);
    const expected = await get('/assets/images/login-slideshow/' + ${JSON.stringify(file)});
    return actual.length === expected.length && actual.every((b,i)=>b===expected[i]);
  })()`);
  assert.ok(await bytesEqual('project-1.webp'));
  const operation = (await fixture.db.query(
    'select operation_id,request from mcpa_auth_private.project_operations where result->>\'id\'=$1',
    [created.id])).rows[0];
  const reservation = await fixture.rpc(actors.admin, 'mcpa_prepare_project_photo', {
    p_id:null, p_operation_id:operation.operation_id, p_extension:'webp'
  });
  assert.deepEqual(reservation, {path:created.project_photo_path, uploaded:true});
  const replay = await fixture.rpc(actors.admin, 'mcpa_save_project', {
    p_id:null, p_version:null, p_patch:operation.request.patch,
    p_reason:operation.request.reason, p_operation_id:operation.operation_id
  });
  assert.equal(replay.id, created.id);
  assert.equal(replay.project_version, created.project_version);
  assert.equal((await read()).length, 1);
  const edit = async () => {
    await click(card);
    await wait("document.querySelector('#screen-site-detail.active') && !MCPANavigation.restoring");
    await click('[data-action=edit-site]');
    await wait("document.querySelector('.site-photo-preview')?.naturalWidth>0");
  };
  await edit();
  await choose('project-2.webp');
  await save(); await saved();
  const [replaced] = await read();
  assert.equal(replaced.project_version, created.project_version + 1);
  assert.notEqual(replaced.project_photo_path, created.project_photo_path);
  assert.equal(await canRead(actors.sky, created.project_photo_path), false);
  assert.equal(await canRead(actors.sky, replaced.project_photo_path), true);
  await assert.rejects(fixture.query(actors.admin,
    'update sites set project_photo_path=$1 where id=$2',[replaced.project_photo_path, fixture.sites.casa]),
    error => error.code === '23514');
  for (const actor of [actors.architect, actors.pau, actors.handler, actors.secretary, null]) {
    assert.equal(await canRead(actor, replaced.project_photo_path), false);
  }
  await go('sites'); await wait(imageReady);
  assert.ok(await bytesEqual('project-2.webp'));
  await edit(); await fill('#site-location','Changed location'); await save(); await saved();
  const [updated] = await read();
  assert.equal(updated.project_photo_path, replaced.project_photo_path);
  const change = async (site, patch) => fixture.rpc(actors.admin, 'mcpa_save_project', {
    p_id: site.id, p_version: site.project_version, p_patch: patch, p_operation_id: randomUUID()
  });
  const reassigned = await change(updated, {assigned_engineer_id:actors.architect.id});
  assert.equal(await canRead(actors.sky, updated.project_photo_path), false);
  assert.equal(await canRead(actors.architect, updated.project_photo_path), true);
  await change(reassigned, {is_active:false});
  assert.equal(await canRead(actors.architect, updated.project_photo_path), false);
  await assert.rejects(fixture.rpc(actors.sky,'mcpa_prepare_project_photo', {
    p_id: created.id, p_operation_id: randomUUID(), p_extension:'png'
  }), error => error.code === '42501');
  console.log('PASS Project photo create, failed upload and retry, exact bytes after reload, replacement, metadata-only edit, assignment and archive access.');
};
