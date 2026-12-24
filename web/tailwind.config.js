/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        jf: {
          bg: '#0b0e14',
          surface: '#121824',
          card: '#182030',
          border: '#253047',
          cyan: '#00a4dc',
          purple: '#aa5cc3',
        },
      },
    },
  },
  plugins: [],
};
