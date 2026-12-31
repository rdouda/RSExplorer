// Looks: a light and a dark one are chosen separately, and the mode says which of them shows.
// The colours are in theme.css under the same names. index.html repeats `applyLook` in short.

export const STYLES = {
  light: [['light', 'Light'], ['white', 'White'], ['paper', 'Paper'], ['sky', 'Sky'], ['sage', 'Sage'], ['blossom', 'Blossom']],
  dark: [['dark', 'Dark'], ['black', 'Black'], ['graphite', 'Graphite'], ['midnight', 'Midnight'], ['arctic', 'Arctic'], ['forest', 'Forest'], ['plum', 'Plum'], ['coffee', 'Coffee']],
};
export const LOOK = ['theme', 'lightStyle', 'darkStyle', 'accent', 'density'];
export const systemDark = matchMedia('(prefers-color-scheme: dark)');

export const isDark = ({ theme }) => theme === 'dark' || (theme !== 'light' && systemDark.matches);

export function applyLook(s) {
  const d = document.documentElement.dataset, mode = isDark(s) ? 'dark' : 'light';
  d.theme = mode;
  d.style = s[`${mode}Style`] || mode;
  d.accent = s.accent || 'cobalt';
  d.density = s.density || 'comfortable';
}
