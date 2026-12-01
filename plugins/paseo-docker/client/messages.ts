/** English-only runtime messages. No other locale is shipped. */

import { defineTranslations } from '@getpaseo/plugin/client'

export const messages = defineTranslations({
  resources: {
    en: {
      title: 'Docker',
      sidebar: 'Docker',
      settings: 'Docker',
      open: 'Open Docker',
      connectLocal: 'Connect local Docker',
      description: 'Containers, images, compose projects, networks and volumes on this machine and on SSH targets.',
    },
  },
})
