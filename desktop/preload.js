const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
const EVENTS = ['ctx', 'act:event', 'shot:busy', 'panel:tab', 'chat:resume'];

contextBridge.exposeInMainWorld('lysten', {
  platform: process.platform,
  authState: invoke('auth:state'), signIn: invoke('auth:signin'), signUp: invoke('auth:signup'), signOut: invoke('auth:signout'),
  verifyCode: invoke('auth:verify'), sendCode: invoke('auth:sendcode'), setPassword: invoke('auth:newpassword'), cancelRecovery: invoke('auth:cancelrecovery'),
  dev: invoke('dev'),
  profile: { get: invoke('profile:get'), save: invoke('profile:save') },
  me: invoke('me'), plans: invoke('plans'), quote: invoke('quote'), checkout: invoke('checkout'),
  act: invoke('act'), cancel: invoke('act:cancel'), undo: invoke('undo'), resize: invoke('resize'), openPanel: invoke('panel:open'), replace: invoke('replace'), docSave: invoke('doc:save'), docShow: invoke('doc:show'), copy: invoke('copy'), hide: invoke('hide'), setPinned: invoke('pin'),
  history: { list: invoke('history:list'), add: invoke('history:add'), clear: invoke('history:clear'),
    export: invoke('history:export'), import: invoke('history:import') },
  chats: { list: invoke('chats:list'), get: invoke('chats:get'), save: invoke('chats:save'), remove: invoke('chats:delete'), resume: invoke('chats:resume') },
  custom: { list: invoke('custom:list'), save: invoke('custom:save'), remove: invoke('custom:delete') },
  settings: { get: invoke('settings:get'), pull: invoke('settings:pull'), set: invoke('settings:set') },
  payments: invoke('payments:history'),
  revision: invoke('revision'), openExternal: invoke('open:external'), openLegal: invoke('legal:open'), captureScreen: invoke('screen:capture'),
  on: (ch, cb) => { if (EVENTS.includes(ch)) ipcRenderer.on(ch, (_e, p) => cb(p)); },
});
