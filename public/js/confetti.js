// A short burst of square confetti inside `box` (.join-done__confetti), skipped with reduced motion. Used after
// joining (join-checkout.js) and after a renewal (subscription-access.js).
window.SplitRushConfetti = (box) => {
  if (!box) return;
  box.replaceChildren();
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const colours = ['#1a73e8', '#22a565', '#f9ab00', '#ea4335', '#c2e7ff', '#a142f4'];
  for (let i = 0; i < 48; i += 1) {
    const piece = document.createElement('i');
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colours[i % colours.length];
    piece.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * 120)}px`);
    piece.style.setProperty('--r', `${Math.round((Math.random() - 0.5) * 1080)}deg`);
    piece.style.setProperty('--d', `${(1.4 + Math.random() * 1.2).toFixed(2)}s`);
    piece.style.setProperty('--delay', `${(Math.random() * 0.35).toFixed(2)}s`);
    if (i % 3 === 0) piece.style.height = '4px';
    box.append(piece);
  }
  setTimeout(() => box.replaceChildren(), 3200);
};
