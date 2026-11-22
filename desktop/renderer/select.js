const bg = document.getElementById('bg');
const box = document.getElementById('box');
let start = null;

window.pick.onShot((url) => { bg.src = url; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.pick.cancel(); });
document.addEventListener('mousedown', (e) => {
  start = { x: e.clientX, y: e.clientY };
  Object.assign(box.style, { display: 'block', left: start.x + 'px', top: start.y + 'px', width: '0px', height: '0px' });
  document.getElementById('hint').style.display = 'none';
});
document.addEventListener('mousemove', (e) => {
  if (!start) return;
  const x = Math.min(start.x, e.clientX), y = Math.min(start.y, e.clientY);
  Object.assign(box.style, { left: x + 'px', top: y + 'px', width: Math.abs(e.clientX - start.x) + 'px', height: Math.abs(e.clientY - start.y) + 'px' });
});
document.addEventListener('mouseup', (e) => {
  if (!start) return;
  const rect = { x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY),
    w: Math.abs(e.clientX - start.x), h: Math.abs(e.clientY - start.y), viewW: window.innerWidth };
  start = null;
  if (rect.w < 12 || rect.h < 12) window.pick.cancel(); else window.pick.done(rect);
});
