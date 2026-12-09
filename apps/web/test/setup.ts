import '@testing-library/jest-dom/vitest';

// jsdom lacks the animation and CSS APIs ui-sdk popups use to wait for exit transitions and lock scrolling.
if (typeof Element !== 'undefined' && !Element.prototype.getAnimations) {
  Element.prototype.getAnimations = () => [];
}
if (typeof CSS !== 'undefined' && !CSS.supports) {
  CSS.supports = () => false;
}
