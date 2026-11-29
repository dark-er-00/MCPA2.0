/* Private, immutable project photographs. Only object paths are saved on sites. */
(function () {
  'use strict';
  const bucket = 'project-photos';
  const extensions = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp'};

  async function save(file, args) {
    const actor = window.MCPAAuth.requireLive();
    if (actor.role !== 'admin') throw new Error('Only an Admin can attach a project photo.');
    const checkActor = () => {
      if (window.MCPAAuth.requireLive().id !== actor.id) throw new Error('Your account changed. Reopen the project before saving.');
    };
    await window.EquipmentPhotos.validate(file);
    checkActor();
    const db = window.EquipmentTracking.client();
    const {data: upload, error} = await db.rpc('mcpa_prepare_project_photo', {
      p_id: args.p_id, p_operation_id: args.p_operation_id, p_extension: extensions[file.type]
    });
    if (error) throw error;
    if (!upload?.path) throw new Error('Project photo storage could not prepare the upload. Retry saving.');
    checkActor();
    if (!upload.uploaded) {
      const result = await db.storage.from(bucket).upload(upload.path, file, {contentType: file.type, upsert: false});
      if (result.error) throw new Error('The project photo upload could not be confirmed. Retry saving to check the upload.');
    }
    checkActor();
    const saved = await db.rpc('mcpa_save_project', {...args, p_patch: {...args.p_patch, project_photo_path: upload.path}});
    if (saved.error) throw saved.error;
    checkActor();
    if (!saved.data?.id) throw new Error('The project save could not be confirmed. Retry saving.');
    return saved.data;
  }

  async function resolve(path) {
    const actor = window.MCPAAuth.requireLive();
    const {data, error} = await window.EquipmentTracking.client().storage.from(bucket).createSignedUrl(path, 300);
    if (error || !data?.signedUrl || window.MCPAAuth.requireLive().id !== actor.id) throw new Error('Photo unavailable.');
    return data.signedUrl;
  }

  window.MCPAProjectPhotoStore ??= {save, resolve};
})();
