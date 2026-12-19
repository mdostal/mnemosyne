// Site motion, from the dostal-tools motion kit: the theme spreads from the theme button (every page),
// cards that start below the fold rise into place once, and a step that passed ("ok": true) draws a check.
// Every effect has a still end state and none runs under prefers-reduced-motion or <html data-motion="reduce">.
// Without this script the page shows the same end state, and the theme button simply does not exist to click.
import { themeWipe, checkmark, drawCheck, whenVisible, reducedMotion } from './motion-kit.js';

const KEY = 'mnemosyne-theme', root = document.documentElement, order = ['auto', 'light', 'dark'];
const mode = () => root.getAttribute('data-theme') || 'auto';
document.querySelectorAll('[data-theme-btn]').forEach((btn) => {
  const label = (m) => { btn.querySelector('.lbl') && (btn.querySelector('.lbl').textContent = `Theme: ${m}`); btn.setAttribute('aria-label', `Colour theme: ${m}. Change theme`); };
  label(mode());
  btn.addEventListener('click', (event) => {
    const next = order[(order.indexOf(mode()) + 1) % order.length];
    // apply must change the theme synchronously: the wipe snapshots before and after it.
    themeWipe(() => (next === 'auto' ? root.removeAttribute('data-theme') : root.setAttribute('data-theme', next)), { from: event });
    try { next === 'auto' ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, next); } catch {}
    label(next);
  });
});

const still = reducedMotion();

// A step that passed: the slot becomes the kit's checkmark, drawn once when it is on screen.
document.querySelectorAll('[data-check]').forEach((slot) => {
  const mark = checkmark();
  if (slot.className) mark.classList.add(...slot.className.split(/\s+/).filter(Boolean));
  slot.replaceWith(mark);
  whenVisible(mark, () => drawCheck(mark), { threshold: 0.6 });
});

// Scroll reveal: only cards that start below the fold, so nothing on the first screen ever blinks out.
if (!still) {
  const below = [...document.querySelectorAll('.reveal')].filter((el) => el.getBoundingClientRect().top > innerHeight);
  below.forEach((el, i) => { el.style.transitionDelay = `${(i % 3) * 60}ms`; el.classList.add('rv-wait'); });
  below.forEach((el) => whenVisible(el, () => el.classList.replace('rv-wait', 'rv-in'), { threshold: 0.15 }));
  // Printed, or a reader who jumps far: show everything at once.
  addEventListener('beforeprint', () => below.forEach((el) => el.classList.remove('rv-wait')));
}
