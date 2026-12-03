(function () {
      'use strict';

      // =========================================================================
      // 1. APPLICATION STATE & LOCALSTORAGE KEYS
      // =========================================================================
      const STORAGE_KEYS = {
        STARRED: 'md_study_starred_v1',
        THEME: 'md_study_theme_v1',
        AUTO_STAR: 'md_study_autostar_v1'
      };

      const state = {
        rawMarkdown: '',
        sourceName: 'note.md',
        docTitle: 'PMP Course Summary Notes',
        blocks: [],        // Parsed hierarchical AST blocks for rendering Study Notes
        headings: [],      // H2, H3, H4 TOC items
        concepts: [],      // Extracted { id, term, definition, category, topic, subtopic, parentConcept, sourceType }
        conceptMap: new Map(),
        starredIds: new Set(),

        // Navigation & Notes View Filters
        activeView: 'notes', // 'notes' | 'match' | 'weak'
        notesSearch: '',
        notesCategory: 'ALL',
        notesStarredOnly: false,
        expandedTopics: new Set(), // Collapsible topic card IDs (collapsed by default)
        slugToCardId: new Map(),   // Maps any H2/H3/H4 heading slug -> parent Topic Card ID
        allTopicCardIds: [],

        // Concept Matching State
        matchSubMode: 'pairs', // 'pairs' | 'quiz'
        matchCategory: 'ALL',
        matchSubtopic: 'ALL',
        matchWeakOnly: false,
        autoStarMistakes: true,
        streak: 0,
        attempts: 0,
        correctHits: 0,

        // Pair Match Board State
        pairRound: [],          // 5 concept objects
        shuffledDefs: [],       // 5 shuffled concept objects
        selectedTermId: null,
        selectedDefId: null,
        matchedPairIds: new Set(),
        wrongTermId: null,
        wrongDefId: null,

        // 4-Choice Straightener Quiz State
        quizDirection: 'def2term', // 'def2term' | 'term2def'
        currentQuizItem: null,
        quizOptions: [],
        quizAnswered: false,

        // Weak Points Hub Flashcard State
        flashcardOpen: false,
        flashcardIndex: 0,
        flashcardFlipped: false,
        weakSearch: ''
      };

      // =========================================================================
      // 2. UTILITY HELPERS (Hashing, Escaping, LaTeX + Inline Markdown Formatter)
      // =========================================================================
      function hashId(str) {
        let h = 2166136261;
        for (let i = 0; i < str.length; i++) {
          h ^= str.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        return 'c_' + (h >>> 0).toString(36);
      }

      function slugify(text) {
        return text
          .toLowerCase()
          .replace(/[^\w\s-]/g, '')
          .trim()
          .replace(/\s+/g, '-')
          .slice(0, 64);
      }

      function escapeHtml(str) {
        return String(str || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }

      function stripMarkdownFormatting(str) {
        return String(str || '')
          .replace(/\*\*(.+?)\*\*/g, '$1')
          .replace(/\*(.+?)\*/g, '$1')
          .replace(/`(.+?)`/g, '$1')
          .replace(/\\text\{([^}]*)\}/g, '$1')
          .replace(/\$/g, '')
          .trim();
      }

      // Render LaTeX ($...$ and $$...$$) via KaTeX if loaded, else graceful math HTML
      function renderMathSegment(tex, displayMode) {
        const cleanTex = tex.trim();
        if (window.katex && typeof window.katex.renderToString === 'function') {
          try {
            return window.katex.renderToString(cleanTex, {
              displayMode: !!displayMode,
              throwOnError: false,
              strict: false
            });
          } catch (err) {
            // Fallback below
          }
        }
        const fallback = escapeHtml(cleanTex)
          .replace(/\\longrightarrow|\\rightarrow/g, '→')
          .replace(/\\Longrightarrow/g, '⇒')
          .replace(/\\times/g, '×')
          .replace(/\\pm/g, '±')
          .replace(/\\supset/g, '⊃')
          .replace(/\\textbf\{([^}]*)\}/g, '<strong>$1</strong>')
          .replace(/\\text\{([^}]*)\}/g, '$1');
        return displayMode
          ? `<div class="my-2 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 font-mono text-xs overflow-x-auto">${fallback}</div>`
          : `<span class="font-mono text-indigo-600 dark:text-indigo-400">${fallback}</span>`;
      }

      // Format inline Markdown (**bold**, *italic*, `code`, $math$, $$blockMath$$)
      function formatInlineMarkdown(rawText) {
        if (!rawText) return '';
        const mathTokens = [];

        // 1. Extract block math $$...$$
        let text = String(rawText).replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => {
          const idx = mathTokens.length;
          mathTokens.push(renderMathSegment(tex, true));
          return `@@MATH_${idx}@@`;
        });

        // 2. Extract inline math $...$ (avoid matching currency like $55 and $100 when escaped or standalone)
        text = text.replace(/\\\$/g, '@@DOLLAR@@');
        text = text.replace(/\$([^$\n]+?)\$/g, (_, tex) => {
          const idx = mathTokens.length;
          mathTokens.push(renderMathSegment(tex, false));
          return `@@MATH_${idx}@@`;
        });

        // 3. Escape HTML safely
        text = escapeHtml(text);

        // 4. Apply Bold, Italic, Code
        text = text
          .replace(/\*\*(.+?)\*\*/g, '<strong class="font-semibold text-slate-900 dark:text-white">$1</strong>')
          .replace(/\*(.+?)\*/g, '<em class="italic">$1</em>')
          .replace(/`(.+?)`/g, '<code class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-mono text-xs">$1</code>')
          .replace(/@@DOLLAR@@/g, '$');

        // 5. Restore Math HTML tokens
        text = text.replace(/@@MATH_(\d+)@@/g, (_, idx) => mathTokens[Number(idx)] || '');
        return text;
      }

      // Mask target concept name inside a definition so Matching mode doesn't give away the answer
      function maskConceptInDefinition(defRaw, termPlain) {
        if (!defRaw || !termPlain) return formatInlineMarkdown(defRaw);
        let masked = defRaw;
        // Strip acronym parentheses e.g. "Change Control Board (CCB)" -> mask full + main phrase
        const variants = [
          termPlain,
          termPlain.replace(/\s*\([^)]*\)\s*/g, '').trim()
        ].filter(v => v && v.length >= 4);

        variants.forEach(v => {
          const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const rx = new RegExp(`\\b${escaped}\\b`, 'gi');
          masked = masked.replace(rx, '[•••]');
        });
        return formatInlineMarkdown(masked);
      }

      function showToast(msg) {
        const toast = document.getElementById('toast-notification');
        const label = document.getElementById('toast-text');
        if (!toast || !label) return;
        label.textContent = msg;
        toast.classList.remove('opacity-0', 'translate-y-2');
        toast.classList.add('opacity-100', 'translate-y-0');
        clearTimeout(showToast._timer);
        showToast._timer = setTimeout(() => {
          toast.classList.add('opacity-0', 'translate-y-2');
          toast.classList.remove('opacity-100', 'translate-y-0');
        }, 2200);
      }

      // =========================================================================
      // 3. SMART MARKDOWN PARSER & SUB-CONCEPT EXTRACTOR
      // =========================================================================
      function sanitizeUploadedMarkdown(raw) {
        if (!raw) return '';
        // If preamble exists before first `# `, strip it cleanly
        const firstH1 = raw.search(/^#\s+/m);
        if (firstH1 > 0) {
          return raw.slice(firstH1).trim();
        }
        return raw.trim();
      }

      function parseTableCells(line) {
        let trimmed = line.trim();
        if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
        if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
        return trimmed.split('|').map(c => c.trim());
      }

      function isTableSeparatorLine(line) {
        const cells = parseTableCells(line);
        return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
      }

      function parseMarkdownAndExtractConcepts(rawMd) {
        const cleanMd = sanitizeUploadedMarkdown(rawMd);
        const lines = cleanMd.split(/\r?\n/);

        const blocks = [];
        const headings = [];
        const concepts = [];
        const conceptMap = new Map();

        let docTitle = 'Study Notes';
        let currentH2 = 'General';
        let currentH3 = '';
        let currentH4 = '';

        function registerConcept({ term, definition, category, topic, subtopic, parentConcept, sourceType }) {
          const cleanTerm = stripMarkdownFormatting(term)
            .replace(/^[:\-–—\s]+|[:\-–—\s]+$/g, '')
            .trim();
          const cleanDefPlain = stripMarkdownFormatting(definition).trim();

          if (!cleanTerm || cleanTerm.length < 2 || cleanTerm.length > 95) return null;
          if (!cleanDefPlain || cleanDefPlain.length < 6) return null;
          // Skip Contents / Introduction / Final Note meta sections for matching bank
          if (/^(contents|introduction|a final note)$/i.test(category)) return null;

          const id = hashId(`${category}|${topic}|${subtopic}|${parentConcept || ''}|${cleanTerm}`);
          if (conceptMap.has(id)) {
            return conceptMap.get(id);
          }

          const item = {
            id,
            term: cleanTerm,
            rawTerm: term.trim(),
            definition: definition.trim(),
            category: category || 'General',
            topic: topic || category || 'General',
            subtopic: subtopic || topic || category || 'General',
            parentConcept: parentConcept || '',
            sourceType: sourceType || 'bullet'
          };
          concepts.push(item);
          conceptMap.set(id, item);
          return item;
        }

        // Extract concept from a single list item text + optional child items
        function tryExtractFromListItem(itemText, childItems, parentTermName) {
          const trimmed = itemText.trim();

          // Pattern 1: **Term** *(optional note)*: Definition  OR  **Term:** Definition  OR  **Term** – Definition
          const colonMatch = trimmed.match(/^\*\*(.+?)\*\*(?:\s*\*\([^)]+\)\*)?\s*(?::|–|—|-|=)\s*(.+)$/);
          if (colonMatch) {
            const rawTerm = colonMatch[1].trim();
            let defPart = colonMatch[2].trim();
            if (childItems && childItems.length > 0) {
              const subSummary = childItems.map(ch => ch.text.trim()).join(' • ');
              defPart = `${defPart} (${subSummary})`;
            }
            return registerConcept({
              term: rawTerm,
              definition: defPart,
              category: currentH2,
              topic: currentH3 || currentH2,
              subtopic: currentH4 || currentH3 || currentH2,
              parentConcept: parentTermName || '',
              sourceType: parentTermName ? 'sub-concept' : 'bullet'
            });
          }

          // Pattern 2: Parent Scenario / Concept header ending with colon (`**Unclear requirements:**`) + sub-bullets!
          const headerBulletMatch = trimmed.match(/^\*\*(.+?)\*\*:?\s*$/);
          if (headerBulletMatch && childItems && childItems.length > 0) {
            const rawTerm = headerBulletMatch[1].replace(/:$/, '').trim();
            const combinedChildren = childItems.map(ch => ch.text.trim()).join(' • ');
            return registerConcept({
              term: rawTerm,
              definition: combinedChildren,
              category: currentH2,
              topic: currentH3 || currentH2,
              subtopic: currentH4 || currentH3 || currentH2,
              parentConcept: parentTermName || '',
              sourceType: 'scenario'
            });
          }

          // Pattern 3: Agile Manifesto Value (`**Individuals and Interactions** over *Processes and Tools*`)
          const manifestoMatch = trimmed.match(/^\*\*(.+?)\*\*\s+(over\s+\*.+?\*)$/i);
          if (manifestoMatch) {
            return registerConcept({
              term: manifestoMatch[1].trim(),
              definition: `Agile Manifesto value: **${manifestoMatch[1].trim()}** ${manifestoMatch[2].trim()}`,
              category: currentH2,
              topic: currentH3 || currentH2,
              subtopic: currentH4 || currentH3 || currentH2,
              parentConcept: 'Agile Manifesto',
              sourceType: 'bullet'
            });
          }

          // Pattern 4: Inline bold definition (`Avoid **Scope Creep**, which is when...` or `A **Work Package** is...` or `Use **Decomposition** to...`)
          const inlineMatch = trimmed.match(/^(?:Avoid|A|An|The|Use|Use a|Use an|Ensure|Always use the|Create a)\s+\*\*(.+?)\*\*,?\s+(?:which is|is|to|where|–|-)\s+(.+)$/i);
          if (inlineMatch) {
            const rawTerm = inlineMatch[1].trim();
            if (rawTerm.split(/\s+/).length <= 6) {
              return registerConcept({
                term: rawTerm,
                definition: trimmed,
                category: currentH2,
                topic: currentH3 || currentH2,
                subtopic: currentH4 || currentH3 || currentH2,
                parentConcept: parentTermName || '',
                sourceType: 'inline'
              });
            }
          }

          return null;
        }

        let i = 0;
        while (i < lines.length) {
          const line = lines[i];
          const trimmed = line.trim();

          // Skip empty lines
          if (!trimmed) {
            i++;
            continue;
          }

          // Horizontal Rule
          if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
            blocks.push({ type: 'hr', category: currentH2 });
            i++;
            continue;
          }

          // Block Math $$...$$ on its own line(s)
          if (trimmed.startsWith('$$')) {
            let mathContent = trimmed;
            if (!trimmed.endsWith('$$') || trimmed === '$$') {
              i++;
              while (i < lines.length && !lines[i].trim().endsWith('$$')) {
                mathContent += '\n' + lines[i];
                i++;
              }
              if (i < lines.length) mathContent += '\n' + lines[i];
            }
            blocks.push({
              type: 'math',
              tex: mathContent.replace(/^\$\$|\$\$$/g, '').trim(),
              category: currentH2,
              topic: currentH3 || currentH2
            });
            i++;
            continue;
          }

          // Headings (#, ##, ###, ####)
          const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
          if (headingMatch) {
            const level = headingMatch[1].length;
            const rawHeadingText = headingMatch[2].trim();
            const plainHeading = stripMarkdownFormatting(rawHeadingText);
            const slug = slugify(`${plainHeading}-${headings.length}`);

            if (level === 1) {
              docTitle = plainHeading;
            } else if (level === 2) {
              currentH2 = plainHeading;
              currentH3 = '';
              currentH4 = '';
            } else if (level === 3) {
              currentH3 = plainHeading;
              currentH4 = '';
            } else if (level === 4) {
              currentH4 = plainHeading;
            }

            if (level >= 2 && !/^contents$/i.test(plainHeading)) {
              headings.push({
                level,
                text: plainHeading,
                slug,
                category: currentH2
              });
            }

            blocks.push({
              type: 'heading',
              level,
              text: rawHeadingText,
              plainText: plainHeading,
              slug,
              category: currentH2
            });
            i++;
            continue;
          }

          // Markdown Tables
          if (trimmed.startsWith('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
            const headers = parseTableCells(lines[i]);
            i += 2; // Skip header + separator
            const rows = [];
            while (i < lines.length && lines[i].trim().startsWith('|')) {
              if (!isTableSeparatorLine(lines[i])) {
                rows.push(parseTableCells(lines[i]));
              }
              i++;
            }

            // Smart Concept Extraction for Tables:
            const rowConceptIds = rows.map(() => []);
            const headerConceptIds = headers.map(() => null);

            // Case A: 2-Row Horizontal Comparison Table (e.g., Change Log | Issue Log | Assumption Log, Grade | Quality, Push | Pull, Procurement 1..7)
            if (rows.length === 1 && headers.length >= 2) {
              headers.forEach((hText, colIdx) => {
                const cellDef = rows[0][colIdx] || '';
                if (cellDef && cellDef.length >= 8) {
                  const cleanH = hText.replace(/^\d+\.\s*/, '').trim();
                  const c = registerConcept({
                    term: cleanH,
                    definition: cellDef,
                    category: currentH2,
                    topic: currentH3 || currentH2,
                    subtopic: currentH4 || currentH3 || currentH2,
                    parentConcept: currentH4 || currentH3 || '',
                    sourceType: 'comparison-table'
                  });
                  if (c) headerConceptIds[colIdx] = c.id;
                }
              });
            }
            // Case B: 4-Column Split Comparison Table (e.g. Risk Responses: Threats | Desc | Opportunities | Desc)
            else if (
              headers.length === 4 &&
              /description/i.test(headers[1]) &&
              /description/i.test(headers[3])
            ) {
              const leftGroup = stripMarkdownFormatting(headers[0]);
              const rightGroup = stripMarkdownFormatting(headers[2]);
              rows.forEach((r, rIdx) => {
                if (r[0] && r[1]) {
                  const cLeft = registerConcept({
                    term: `${stripMarkdownFormatting(r[0])} (${leftGroup.includes('Threat') ? 'Threat' : leftGroup})`,
                    definition: r[1],
                    category: currentH2,
                    topic: currentH3 || currentH2,
                    subtopic: currentH4 || currentH3 || currentH2,
                    parentConcept: leftGroup,
                    sourceType: 'table'
                  });
                  if (cLeft) rowConceptIds[rIdx].push(cLeft.id);
                }
                if (r[2] && r[3]) {
                  const cRight = registerConcept({
                    term: `${stripMarkdownFormatting(r[2])} (${rightGroup.includes('Opportunit') ? 'Opportunity' : rightGroup})`,
                    definition: r[3],
                    category: currentH2,
                    topic: currentH3 || currentH2,
                    subtopic: currentH4 || currentH3 || currentH2,
                    parentConcept: rightGroup,
                    sourceType: 'table'
                  });
                  if (cRight) rowConceptIds[rIdx].push(cRight.id);
                }
              });
            }
            // Case C: Standard Multi-Row Concept / Focus Area / Artifact / Method / Contract Tables
            else if (rows.length >= 2) {
              const firstColIsIndex = /^(\#|rank|req\s*\#)$/i.test(stripMarkdownFormatting(headers[0]));
              const termCol = firstColIsIndex ? 1 : 0;

              // Skip pure example matrix tables (Stakeholder names Billy/Anne, Defects Scratch/Bent, Crystal L6/E6, RACI Ann/Ben, CPM ES/EF node)
              const skipMatrix = /^(stakeholders|defects|name|early start \(es\)|criticality)/i.test(stripMarkdownFormatting(headers[0])) ||
                /^req\s*\#/i.test(stripMarkdownFormatting(headers[0]));

              if (!skipMatrix && headers.length >= 2) {
                rows.forEach((r, rIdx) => {
                  const rawCellTerm = r[termCol] || '';
                  if (!rawCellTerm) return;

                  const descParts = [];
                  for (let col = termCol + 1; col < r.length; col++) {
                    const val = (r[col] || '').trim();
                    if (!val) continue;
                    const colHeader = stripMarkdownFormatting(headers[col] || '');
                    if (headers.length > 2 && colHeader && !/^(description|when to use|tailoring idea|responsibility)$/i.test(colHeader)) {
                      descParts.push(`**${colHeader}:** ${val}`);
                    } else {
                      descParts.push(val);
                    }
                  }
                  if (descParts.length > 0) {
                    const c = registerConcept({
                      term: rawCellTerm,
                      definition: descParts.join(' • '),
                      category: currentH2,
                      topic: currentH3 || currentH2,
                      subtopic: currentH4 || currentH3 || currentH2,
                      parentConcept: currentH4 || currentH3 || '',
                      sourceType: 'table'
                    });
                    if (c) rowConceptIds[rIdx].push(c.id);
                  }
                });
              }
            }

            blocks.push({
              type: 'table',
              headers,
              rows,
              headerConceptIds,
              rowConceptIds,
              category: currentH2,
              topic: currentH3 || currentH2
            });
            continue;
          }

          // Bullet or Ordered Lists (supporting nested sub-bullets + math lines inside list items)
          const listMatch = line.match(/^(\s*)([*\-+]|\d+\.)\s+(.+)$/);
          if (listMatch) {
            const listItems = [];

            while (i < lines.length) {
              const curLine = lines[i];
              if (!curLine.trim()) break;

              // Attach indented $$...$$ formula line directly to most recent list item
              if (/^\s+\$\$/.test(curLine)) {
                const formulaText = curLine.trim();
                if (listItems.length > 0) {
                  const lastTop = listItems[listItems.length - 1];
                  if (lastTop.children.length > 0) {
                    lastTop.children[lastTop.children.length - 1].text += ' ' + formulaText;
                  } else {
                    lastTop.text += ' ' + formulaText;
                  }
                }
                i++;
                continue;
              }

              const m = curLine.match(/^(\s*)([*\-+]|\d+\.)\s+(.+)$/);
              if (!m) break;

              const indent = m[1].replace(/\t/g, '  ').length;
              const marker = m[2];
              const content = m[3].trim();

              if (indent < 2 || listItems.length === 0) {
                listItems.push({
                  marker,
                  ordered: /^\d+\./.test(marker),
                  text: content,
                  conceptId: null,
                  children: []
                });
              } else {
                const parent = listItems[listItems.length - 1];
                parent.children.push({
                  indent,
                  marker,
                  ordered: /^\d+\./.test(marker),
                  text: content,
                  conceptId: null
                });
              }
              i++;
            }

            // Extract parent concepts and nested sub-concepts (Sub-Concept Star!)
            listItems.forEach(item => {
              const parentConceptObj = tryExtractFromListItem(item.text, item.children, currentH4 || currentH3 || '');
              if (parentConceptObj) {
                item.conceptId = parentConceptObj.id;
              }
              const parentLabel = parentConceptObj
                ? parentConceptObj.term
                : stripMarkdownFormatting(item.text).replace(/:$/, '').slice(0, 60);

              item.children.forEach(child => {
                const subObj = tryExtractFromListItem(child.text, [], parentLabel);
                if (subObj) {
                  child.conceptId = subObj.id;
                } else if (
                  // Also allow starring concise named sub-concepts under Artifacts / Plans / Logs / Contracts / AI Strategies
                  child.text.length >= 3 &&
                  child.text.length <= 65 &&
                  /^(plans|logs and registers|strategy documents|fixed price contracts|cost reimbursable contracts|automation|assistance|augmentation|agile|common|other)/i.test(parentLabel)
                ) {
                  const artifactObj = registerConcept({
                    term: child.text,
                    definition: `**${parentLabel}** item under *${currentH4 || currentH3 || currentH2}*${parentConceptObj ? ` — ${parentConceptObj.definition}` : ''}.`,
                    category: currentH2,
                    topic: currentH3 || currentH2,
                    subtopic: currentH4 || currentH3 || currentH2,
                    parentConcept: parentLabel,
                    sourceType: 'sub-concept'
                  });
                  if (artifactObj) child.conceptId = artifactObj.id;
                }
              });
            });

            // Skip duplicating the raw Markdown `## Contents` list since we have the interactive TOC sidebar
            if (!/^contents$/i.test(currentH2)) {
              blocks.push({
                type: 'list',
                ordered: listItems[0] ? listItems[0].ordered : false,
                items: listItems,
                category: currentH2,
                topic: currentH3 || currentH2
              });
            }
            continue;
          }

          // Standard Paragraph
          let paraLines = [trimmed];
          i++;
          while (
            i < lines.length &&
            lines[i].trim() &&
            !/^(#{1,4}\s+|(\*{3,}|-{3,}|_{3,})$|\||(\s*)([*\-+]|\d+\.)\s+|\$\$)/.test(lines[i].trim())
          ) {
            paraLines.push(lines[i].trim());
            i++;
          }
          const paraText = paraLines.join(' ');
          blocks.push({
            type: 'paragraph',
            text: paraText,
            category: currentH2,
            topic: currentH3 || currentH2
          });
        }

        // Remove `Contents` heading block if we hid its list
        const filteredBlocks = blocks.filter(b => !(b.type === 'heading' && /^contents$/i.test(b.plainText)));

        return {
          cleanMd,
          docTitle,
          blocks: filteredBlocks,
          headings,
          concepts,
          conceptMap
        };
      }

      // =========================================================================
      // 4. STAR / WEAK POINT MANAGEMENT & PERSISTENCE
      // =========================================================================
      function loadPersistedState() {
        try {
          const savedTheme = localStorage.getItem(STORAGE_KEYS.THEME);
          if (savedTheme === 'dark' || (!savedTheme && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
            document.documentElement.classList.add('dark');
          } else {
            document.documentElement.classList.remove('dark');
          }

          const savedAuto = localStorage.getItem(STORAGE_KEYS.AUTO_STAR);
          if (savedAuto !== null) {
            state.autoStarMistakes = savedAuto === 'true';
          }

          const rawStars = localStorage.getItem(STORAGE_KEYS.STARRED);
          if (rawStars) {
            const parsed = JSON.parse(rawStars);
            if (Array.isArray(parsed)) {
              state.starredIds = new Set(parsed);
            }
          }
        } catch (err) {
          console.warn('Storage read fallback:', err);
        }
        syncThemeIcon();
      }

      function saveStars() {
        try {
          // Only keep valid concept IDs or preserve external ones cleanly
          localStorage.setItem(STORAGE_KEYS.STARRED, JSON.stringify(Array.from(state.starredIds)));
        } catch (err) {
          console.warn('Storage write error:', err);
        }
        updateAllStarCounters();
      }

      function toggleConceptStar(conceptId, silent) {
        if (!conceptId || !state.conceptMap.has(conceptId)) return false;
        const isNowStarred = !state.starredIds.has(conceptId);
        if (isNowStarred) {
          state.starredIds.add(conceptId);
          if (!silent) showToast('⭐ Marked as Weak Point');
        } else {
          state.starredIds.delete(conceptId);
          if (!silent) showToast('Removed from Weak Points');
        }
        saveStars();
        syncInlineStarButtons(conceptId);
        if (state.activeView === 'notes' && state.notesStarredOnly) {
          renderStudyNotes();
        }
        if (state.activeView === 'weak') {
          renderWeakPointsHub();
        }
        if (state.activeView === 'match') {
          updateMatchPoolStats();
          syncQuizStarButton();
        }
        return isNowStarred;
      }

      function getActiveStarredConcepts() {
        return state.concepts.filter(c => state.starredIds.has(c.id));
      }

      function updateAllStarCounters() {
        const count = getActiveStarredConcepts().length;
        const ids = [
          'header-star-count',
          'desktop-weak-badge',
          'mobile-weak-badge',
          'sidebar-weak-count',
          'notes-starred-pill'
        ];
        ids.forEach(id => {
          const el = document.getElementById(id);
          if (el) {
            el.textContent = id === 'header-star-count' ? `${count} starred` : String(count);
          }
        });
      }

      // Fast DOM update for inline star buttons without full document re-render
      function syncInlineStarButtons(conceptId) {
        const isStarred = state.starredIds.has(conceptId);
        document.querySelectorAll(`[data-star-id="${conceptId}"]`).forEach(btn => {
          btn.setAttribute('aria-pressed', isStarred ? 'true' : 'false');
          btn.innerHTML = isStarred
            ? '<i class="ph-fill ph-star text-amber-500 text-base"></i>'
            : '<i class="ph ph-star text-slate-400 hover:text-amber-500 text-base"></i>';
        });
        document.querySelectorAll(`[data-concept-row="${conceptId}"]`).forEach(row => {
          row.classList.toggle('concept-item-starred', isStarred);
        });
        // Also update the parent Topic Card header's Weak Point ⭐ counter badge live
        document.querySelectorAll('[data-card-star-ids]').forEach(badge => {
          const ids = (badge.getAttribute('data-card-star-ids') || '').split(',').filter(Boolean);
          const count = ids.filter(id => state.starredIds.has(id)).length;
          const countSpan = badge.querySelector('.card-star-count');
          if (countSpan) countSpan.textContent = String(count);
          badge.classList.toggle('hidden', count === 0);
          badge.classList.toggle('inline-flex', count > 0);
        });
      }

      function renderStarButtonHtml(conceptId) {
        if (!conceptId) return '';
        const isStarred = state.starredIds.has(conceptId);
        return `<button type="button" data-star-id="${conceptId}" aria-pressed="${isStarred ? 'true' : 'false'}" title="Mark / Unmark Weak Point" class="star-toggle-btn shrink-0 p-1 rounded-lg hover:bg-amber-500/15 transition inline-flex items-center justify-center align-middle">
          ${isStarred
            ? '<i class="ph-fill ph-star text-amber-500 text-base"></i>'
            : '<i class="ph ph-star text-slate-400 hover:text-amber-500 text-base"></i>'}
        </button>`;
      }

      // =========================================================================
      // 5. RENDERING: TOC SIDEBAR, CATEGORY FILTERS & STUDY NOTES
      // =========================================================================
      function populateCategoryDropdowns() {
        const categories = [];
        const seen = new Set();
        state.headings.forEach(h => {
          if (h.level === 2 && !seen.has(h.category)) {
            seen.add(h.category);
            categories.push(h.category);
          }
        });

        const notesSelect = document.getElementById('notes-category-select');
        if (notesSelect) {
          notesSelect.innerHTML = '<option value="ALL">All Chapters & Sections</option>' +
            categories.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
          notesSelect.value = seen.has(state.notesCategory) ? state.notesCategory : 'ALL';
        }

        const conceptCats = Array.from(new Set(state.concepts.map(c => c.category)));
        const matchTopicSelect = document.getElementById('match-topic-select');
        if (matchTopicSelect) {
          matchTopicSelect.innerHTML = `<option value="ALL">All Topics (${state.concepts.length})</option>` +
            conceptCats.map(cat => {
              const cnt = state.concepts.filter(c => c.category === cat).length;
              return `<option value="${escapeHtml(cat)}">${escapeHtml(cat)} (${cnt})</option>`;
            }).join('');
          matchTopicSelect.value = conceptCats.includes(state.matchCategory) ? state.matchCategory : 'ALL';
        }
        populateMatchSubtopics();
      }

      function populateMatchSubtopics() {
        const subSelect = document.getElementById('match-subtopic-select');
        if (!subSelect) return;
        const basePool = state.matchCategory === 'ALL'
          ? state.concepts
          : state.concepts.filter(c => c.category === state.matchCategory);

        const subtopics = Array.from(new Set(basePool.map(c => c.topic || c.subtopic).filter(Boolean)));
        subSelect.innerHTML = `<option value="ALL">All Subsections (${basePool.length})</option>` +
          subtopics.map(st => {
            const cnt = basePool.filter(c => (c.topic || c.subtopic) === st).length;
            return `<option value="${escapeHtml(st)}">${escapeHtml(st)} (${cnt})</option>`;
          }).join('');

        if (!subtopics.includes(state.matchSubtopic)) {
          state.matchSubtopic = 'ALL';
        }
        subSelect.value = state.matchSubtopic;
      }

      function renderTocTree() {
        const container = document.getElementById('toc-tree');
        if (!container) return;
        const filterQ = (document.getElementById('toc-filter-input')?.value || '').trim().toLowerCase();

        const filtered = state.headings.filter(h => !filterQ || h.text.toLowerCase().includes(filterQ));
        if (filtered.length === 0) {
          container.innerHTML = '<p class="px-3 py-4 text-slate-400 text-xs">No matching sections</p>';
          return;
        }

        container.innerHTML = filtered.map(h => {
          const indentClass = h.level === 2
            ? 'font-bold text-slate-800 dark:text-slate-100 mt-2 py-1.5 px-2.5'
            : h.level === 3
              ? 'font-medium text-slate-600 dark:text-slate-300 pl-5 pr-2.5 py-1'
              : 'text-slate-500 dark:text-slate-400 pl-8 pr-2.5 py-1 text-[11px]';
          return `<button type="button" data-toc-slug="${h.slug}" data-toc-cat="${escapeHtml(h.category)}"
            class="w-full text-left rounded-xl hover:bg-indigo-50 dark:hover:bg-slate-800/80 hover:text-indigo-600 dark:hover:text-indigo-400 transition block truncate ${indentClass}">
            ${escapeHtml(h.text)}
          </button>`;
        }).join('');
      }

      // Collect concept IDs inside a block so Topic Card headers show exact Concept & Starred counts
      function collectBlockConceptIds(block, targetSet) {
        if (!block) return;
        if (block.type === 'list') {
          block.items.forEach(item => {
            if (item.conceptId) targetSet.add(item.conceptId);
            item.children.forEach(ch => {
              if (ch.conceptId) targetSet.add(ch.conceptId);
            });
          });
        } else if (block.type === 'table') {
          (block.headerConceptIds || []).forEach(id => { if (id) targetSet.add(id); });
          (block.rowConceptIds || []).forEach(arr => {
            (arr || []).forEach(id => { if (id) targetSet.add(id); });
          });
        }
      }

      // Group flat Markdown AST blocks into Chapter Sections -> Collapsible Topic Cards
      function buildTopicCardHierarchy() {
        const heroBlocks = [];
        const chapters = [];
        const slugToCardId = new Map();
        const allCardIds = [];

        let currentChapter = null;
        let currentCard = null;
        let pendingH2Blocks = [];

        function finalizeChapter() {
          if (!currentChapter) return;

          if (currentChapter.cards.length === 0) {
            // Standalone H2 with no H3 subtopics (e.g. Introduction, A Final Note) -> 1 Topic Card
            const cardId = `card_${currentChapter.slug}`;
            const cIds = new Set();
            const subheadings = [];
            pendingH2Blocks.forEach(b => {
              collectBlockConceptIds(b, cIds);
              if (b.type === 'heading' && b.level === 4) {
                subheadings.push({ text: b.plainText, slug: b.slug });
              }
            });
            const soloCard = {
              id: cardId,
              title: currentChapter.title,
              plainTitle: currentChapter.plainTitle,
              slug: currentChapter.slug,
              category: currentChapter.category,
              topicKey: currentChapter.plainTitle,
              subheadings,
              blocks: pendingH2Blocks,
              conceptIds: cIds,
              isStandaloneH2: true
            };
            slugToCardId.set(currentChapter.slug, cardId);
            subheadings.forEach(sh => slugToCardId.set(sh.slug, cardId));
            allCardIds.push(cardId);
            currentChapter.cards.push(soloCard);
          } else if (pendingH2Blocks.length > 0) {
            // Check if H2 has substantial overview content before first H3 (e.g. PMP Fast Track tips)
            const hasRichContent = pendingH2Blocks.some(b => b.type === 'list' || b.type === 'table' || b.type === 'math') ||
              pendingH2Blocks.length > 1;
            if (hasRichContent) {
              const cardId = `card_${currentChapter.slug}_overview`;
              const cIds = new Set();
              const subheadings = [];
              pendingH2Blocks.forEach(b => {
                collectBlockConceptIds(b, cIds);
                if (b.type === 'heading' && b.level === 4) {
                  subheadings.push({ text: b.plainText, slug: b.slug });
                }
              });
              const overviewCard = {
                id: cardId,
                title: `${currentChapter.title} — Core Overview`,
                plainTitle: `${currentChapter.plainTitle} — Core Overview`,
                slug: currentChapter.slug,
                category: currentChapter.category,
                topicKey: currentChapter.plainTitle,
                subheadings,
                blocks: pendingH2Blocks,
                conceptIds: cIds,
                isStandaloneH2: false
              };
              slugToCardId.set(currentChapter.slug, cardId);
              subheadings.forEach(sh => slugToCardId.set(sh.slug, cardId));
              allCardIds.unshift(cardId);
              currentChapter.cards.unshift(overviewCard);
            } else {
              currentChapter.introBlocks = pendingH2Blocks;
            }
          }

          chapters.push(currentChapter);
          currentChapter = null;
          currentCard = null;
          pendingH2Blocks = [];
        }

        state.blocks.forEach(block => {
          if (block.type === 'hr') return; // Cards provide clean visual boundaries

          if (block.type === 'heading' && block.level === 2) {
            finalizeChapter();
            currentChapter = {
              title: block.text,
              plainTitle: block.plainText,
              slug: block.slug,
              category: block.category,
              introBlocks: [],
              cards: []
            };
            return;
          }

          if (!currentChapter) {
            heroBlocks.push(block);
            return;
          }

          if (block.type === 'heading' && block.level === 3) {
            const cardId = `card_${block.slug}`;
            currentCard = {
              id: cardId,
              title: block.text,
              plainTitle: block.plainText,
              slug: block.slug,
              category: currentChapter.category,
              topicKey: block.plainText,
              subheadings: [],
              blocks: [],
              conceptIds: new Set(),
              isStandaloneH2: false
            };
            slugToCardId.set(block.slug, cardId);
            allCardIds.push(cardId);
            currentChapter.cards.push(currentCard);
            return;
          }

          if (currentCard) {
            currentCard.blocks.push(block);
            collectBlockConceptIds(block, currentCard.conceptIds);
            if (block.type === 'heading' && block.level === 4) {
              currentCard.subheadings.push({ text: block.plainText, slug: block.slug });
              slugToCardId.set(block.slug, currentCard.id);
            }
          } else {
            pendingH2Blocks.push(block);
          }
        });

        finalizeChapter();

        state.slugToCardId = slugToCardId;
        state.allTopicCardIds = allCardIds;
        return { heroBlocks, chapters };
      }

      // Render an individual block inside a Topic Card body (returns '' if filtered out)
      function renderSingleBlockHtml(block, q, starredOnly) {
        if (block.type === 'heading') {
          if (starredOnly && block.level > 2) return '';
          if (q && !block.plainText.toLowerCase().includes(q) && block.level > 2) return '';
          const tag = `h${block.level}`;
          return `<${tag} id="${block.slug}">${formatInlineMarkdown(block.text)}</${tag}>`;
        }

        if (block.type === 'math') {
          if (starredOnly) return '';
          if (q && !block.tex.toLowerCase().includes(q)) return '';
          return `<div class="my-3 overflow-x-auto">${renderMathSegment(block.tex, true)}</div>`;
        }

        if (block.type === 'paragraph') {
          if (starredOnly) return '';
          if (q && !block.text.toLowerCase().includes(q)) return '';
          return `<p class="text-sm sm:text-[15px] text-slate-700 dark:text-slate-300">${formatInlineMarkdown(block.text)}</p>`;
        }

        if (block.type === 'list') {
          const renderedItems = [];
          block.items.forEach(item => {
            const itemStarred = item.conceptId && state.starredIds.has(item.conceptId);
            const matchingChildren = item.children.filter(ch => {
              const chStarred = ch.conceptId && state.starredIds.has(ch.conceptId);
              if (starredOnly && !chStarred && !itemStarred) return false;
              if (q && !ch.text.toLowerCase().includes(q) && !item.text.toLowerCase().includes(q)) return false;
              return true;
            });

            const selfMatchesQ = !q || item.text.toLowerCase().includes(q);
            const keepParent = starredOnly
              ? (itemStarred || matchingChildren.length > 0)
              : (selfMatchesQ || matchingChildren.length > 0);

            if (!keepParent) return;

            let childrenHtml = '';
            if (matchingChildren.length > 0) {
              const subListTag = matchingChildren[0].ordered ? 'ol' : 'ul';
              const subMarkerClass = matchingChildren[0].ordered ? 'list-decimal' : 'list-disc';
              childrenHtml = `<${subListTag} class="mt-1.5 ml-5 space-y-1 ${subMarkerClass} text-slate-600 dark:text-slate-300">
                ${matchingChildren.map(ch => {
                  const chStarredClass = ch.conceptId && state.starredIds.has(ch.conceptId) ? 'concept-item-starred pl-2 rounded-lg' : '';
                  return `<li ${ch.conceptId ? `data-concept-row="${ch.conceptId}"` : ''} class="text-xs sm:text-sm leading-relaxed py-0.5 ${chStarredClass}">
                    <div class="flex items-start justify-between gap-2">
                      <span class="flex-1">${formatInlineMarkdown(ch.text)}</span>
                      ${renderStarButtonHtml(ch.conceptId)}
                    </div>
                  </li>`;
                }).join('')}
              </${subListTag}>`;
            }

            const rowStarClass = itemStarred ? 'concept-item-starred' : '';
            renderedItems.push(`<li ${item.conceptId ? `data-concept-row="${item.conceptId}"` : ''}
              class="rounded-xl px-2.5 py-1.5 border-l-2 border-transparent transition ${rowStarClass}">
              <div class="flex items-start justify-between gap-2">
                <div class="flex-1 text-sm sm:text-[15px] leading-relaxed text-slate-700 dark:text-slate-200">
                  ${block.ordered ? `<span class="font-semibold text-indigo-600 dark:text-indigo-400 mr-1">${escapeHtml(item.marker)}</span>` : '• '}
                  ${formatInlineMarkdown(item.text)}
                  ${childrenHtml}
                </div>
                ${renderStarButtonHtml(item.conceptId)}
              </div>
            </li>`);
          });

          if (renderedItems.length === 0) return '';
          return `<ul class="space-y-1 my-2.5 list-none">${renderedItems.join('')}</ul>`;
        }

        if (block.type === 'table') {
          const hasHeaderConcepts = block.headerConceptIds && block.headerConceptIds.some(Boolean);

          if (hasHeaderConcepts && block.rows.length === 1) {
            const anyHeaderStarred = block.headerConceptIds.some(id => id && state.starredIds.has(id));
            const matchesQ = !q ||
              block.headers.some(h => h.toLowerCase().includes(q)) ||
              block.rows[0].some(c => c.toLowerCase().includes(q));

            if (starredOnly && !anyHeaderStarred) return '';
            if (!matchesQ) return '';

            return `<div class="my-4 overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-800">
              <table class="w-full text-left border-collapse text-xs sm:text-sm">
                <thead>
                  <tr class="bg-slate-100/90 dark:bg-slate-800/90 border-b border-slate-200 dark:border-slate-700">
                    ${block.headers.map((h, colIdx) => {
                      const cid = block.headerConceptIds[colIdx];
                      return `<th class="p-3 font-bold text-slate-800 dark:text-slate-100 align-top">
                        <div class="flex items-center justify-between gap-2">
                          <span>${formatInlineMarkdown(h)}</span>
                          ${renderStarButtonHtml(cid)}
                        </div>
                      </th>`;
                    }).join('')}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    ${block.rows[0].map((cell, colIdx) => {
                      const cid = block.headerConceptIds[colIdx];
                      const cStar = cid && state.starredIds.has(cid) ? 'concept-item-starred' : '';
                      return `<td ${cid ? `data-concept-row="${cid}"` : ''} class="p-3 align-top text-slate-700 dark:text-slate-300 border-r last:border-r-0 border-slate-100 dark:border-slate-800 ${cStar}">
                        ${formatInlineMarkdown(cell)}
                      </td>`;
                    }).join('')}
                  </tr>
                </tbody>
              </table>
            </div>`;
          }

          const visibleRows = [];
          block.rows.forEach((row, rIdx) => {
            const cIds = block.rowConceptIds[rIdx] || [];
            const rowIsStarred = cIds.some(id => state.starredIds.has(id));
            const rowMatchesQ = !q ||
              row.some(c => c.toLowerCase().includes(q)) ||
              block.headers.some(h => h.toLowerCase().includes(q));

            if (starredOnly && !rowIsStarred) return;
            if (!rowMatchesQ) return;
            visibleRows.push({ row, cIds, rowIsStarred });
          });

          if (visibleRows.length === 0) return '';

          const showActionStarCol = visibleRows.some(vr => vr.cIds.length > 0);
          return `<div class="my-4 overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-800">
            <table class="w-full text-left border-collapse text-xs sm:text-sm">
              <thead>
                <tr class="bg-slate-100/90 dark:bg-slate-800/90 border-b border-slate-200 dark:border-slate-700">
                  ${block.headers.map(h => `<th class="p-3 font-bold text-slate-800 dark:text-slate-100">${formatInlineMarkdown(h)}</th>`).join('')}
                  ${showActionStarCol ? '<th class="p-2.5 w-12 text-center font-bold text-amber-500" title="Star Weak Point">⭐</th>' : ''}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
                ${visibleRows.map(({ row, cIds, rowIsStarred }) => {
                  const primaryId = cIds[0] || '';
                  return `<tr ${primaryId ? `data-concept-row="${primaryId}"` : ''} class="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition ${rowIsStarred ? 'concept-item-starred' : ''}">
                    ${block.headers.map((_, colIdx) => `<td class="p-3 align-top text-slate-700 dark:text-slate-300">${formatInlineMarkdown(row[colIdx] || '')}</td>`).join('')}
                    ${showActionStarCol ? `<td class="p-2 text-center align-middle whitespace-nowrap">${cIds.map(id => renderStarButtonHtml(id)).join('')}</td>` : ''}
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`;
        }

        return '';
      }

      function renderStudyNotes() {
        const container = document.getElementById('markdown-render-container');
        if (!container) return;

        const q = state.notesSearch.trim().toLowerCase();
        const catFilter = state.notesCategory;
        const starredOnly = state.notesStarredOnly;
        const forceAutoExpand = Boolean(q || starredOnly);

        const { heroBlocks, chapters } = buildTopicCardHierarchy();
        const outputSections = [];
        let visibleTopicCount = 0;

        // 1. Compact Document Hero Banner (only when viewing All Chapters without filters)
        if (catFilter === 'ALL' && !q && !starredOnly && heroBlocks.length > 0) {
          const heroHtml = heroBlocks
            .map(b => renderSingleBlockHtml(b, '', false))
            .filter(Boolean)
            .join('');
          if (heroHtml) {
            outputSections.push(`<div class="bg-gradient-to-br from-indigo-600/10 via-violet-500/5 to-white dark:from-indigo-500/15 dark:via-slate-900 dark:to-slate-900 rounded-2xl border border-indigo-200/70 dark:border-indigo-800/60 p-5 sm:p-6 shadow-2xs">
              ${heroHtml}
              <p class="text-xs text-indigo-600 dark:text-indigo-400 font-semibold mt-2 mb-0 flex items-center gap-1.5">
                <i class="ph-bold ph-hand-tap"></i>
                <span>Tap any topic card below to expand its study notes, tables, and ⭐ weak-point stars.</span>
              </p>
            </div>`);
          }
        }

        // 2. Render Chapters & Collapsible Topic Cards
        chapters.forEach(chapter => {
          if (catFilter !== 'ALL' && chapter.category !== catFilter) return;

          const renderedCards = [];

          chapter.cards.forEach(card => {
            const titleMatchesQ = q && card.plainTitle.toLowerCase().includes(q);
            // If card title itself matches search, show all blocks inside that card; otherwise filter blocks by q
            const effectiveQ = titleMatchesQ ? '' : q;
            const bodyParts = card.blocks
              .map(b => renderSingleBlockHtml(b, effectiveQ, starredOnly))
              .filter(Boolean);

            if (bodyParts.length === 0 && !titleMatchesQ) return;

            visibleTopicCount++;
            const isOpen = forceAutoExpand || state.expandedTopics.has(card.id);
            const conceptIdList = Array.from(card.conceptIds);
            const totalConcepts = conceptIdList.length;
            const starredCount = conceptIdList.filter(id => state.starredIds.has(id)).length;

            // Subtopic preview line shown when collapsed so users can scan sub-sections effortlessly
            const subPreviewText = card.subheadings.length > 0
              ? card.subheadings.slice(0, 4).map(s => s.text).join(' • ') + (card.subheadings.length > 4 ? ` +${card.subheadings.length - 4} more` : '')
              : '';

            // Quick jump chips + "Match This Topic" bar shown inside expanded card
            const hasQuickBar = card.subheadings.length > 1 || totalConcepts > 0;
            const quickBarHtml = hasQuickBar
              ? `<div class="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100 dark:border-slate-800/80">
                  <div class="flex flex-wrap items-center gap-1.5">
                    ${card.subheadings.map(sh => `<button type="button" data-sub-jump="${sh.slug}"
                      class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-indigo-50 dark:bg-slate-800 dark:hover:bg-indigo-950/60 text-slate-600 hover:text-indigo-600 dark:text-slate-300 dark:hover:text-indigo-400 text-[11px] font-medium transition">
                      #${escapeHtml(sh.text)}
                    </button>`).join('')}
                  </div>
                  ${totalConcepts > 0
                    ? `<button type="button" data-practice-cat="${escapeHtml(card.category)}" data-practice-topic="${escapeHtml(card.topicKey)}"
                        class="px-3 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/70 dark:hover:bg-indigo-900/70 text-indigo-700 dark:text-indigo-300 text-xs font-semibold transition flex items-center gap-1.5 shrink-0">
                        <i class="ph-bold ph-puzzle-piece"></i>
                        <span>Match This Topic (${totalConcepts})</span>
                      </button>`
                    : ''}
                </div>`
              : '';

            renderedCards.push(`<div id="${card.slug}" data-topic-card="${card.id}"
              class="scroll-mt-24 rounded-2xl bg-white dark:bg-slate-900 border transition-all duration-150 ${isOpen
                ? 'border-indigo-300 dark:border-indigo-700/80 shadow-sm ring-1 ring-indigo-500/10'
                : 'border-slate-200/85 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-slate-700 shadow-2xs'}">
              <!-- Card Header (Always Visible — Tap to Expand / Collapse) -->
              <button type="button" data-toggle-topic="${card.id}" aria-expanded="${isOpen ? 'true' : 'false'}"
                class="w-full text-left px-4 py-3.5 sm:px-5 sm:py-4 flex items-center justify-between gap-3 rounded-2xl focus:outline-none group">
                <div class="min-w-0 flex-1 flex items-start gap-3">
                  <span class="mt-0.5 w-7 h-7 rounded-xl flex items-center justify-center shrink-0 transition ${isOpen
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 group-hover:bg-indigo-50 dark:group-hover:bg-indigo-950/60 group-hover:text-indigo-600 dark:group-hover:text-indigo-400'}">
                    <i class="ph-bold ${isOpen ? 'ph-book-open-text' : 'ph-folder-Notch'} text-sm"></i>
                  </span>
                  <div class="min-w-0 flex-1">
                    <h3 class="topic-card-heading font-bold text-slate-800 dark:text-slate-100 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition">
                      ${formatInlineMarkdown(card.title)}
                    </h3>
                    ${subPreviewText
                      ? `<p class="topic-subpreview text-[11px] sm:text-xs text-slate-400 dark:text-slate-500 truncate mt-0.5 !mb-0 ${isOpen ? 'hidden' : ''}">
                          ${escapeHtml(subPreviewText)}
                        </p>`
                      : ''}
                  </div>
                </div>

                <!-- Right Meta Badges + Caret -->
                <div class="flex items-center gap-2 shrink-0">
                  <span data-card-star-ids="${conceptIdList.join(',')}"
                    class="${starredCount > 0 ? 'inline-flex' : 'hidden'} items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-xs font-bold">
                    <i class="ph-fill ph-star text-amber-500"></i>
                    <span class="card-star-count">${starredCount}</span>
                  </span>
                  ${totalConcepts > 0
                    ? `<span class="hidden sm:inline-flex px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 text-[11px] font-semibold">
                        ${totalConcepts} concept${totalConcepts === 1 ? '' : 's'}
                      </span>`
                    : ''}
                  <span class="w-7 h-7 rounded-lg bg-slate-50 dark:bg-slate-800/80 flex items-center justify-center text-slate-400 group-hover:text-indigo-500 transition">
                    <i class="topic-caret-icon ph-bold ph-caret-down text-sm transition-transform duration-200 ${isOpen ? 'rotate-180 text-indigo-600 dark:text-indigo-400' : ''}"></i>
                  </span>
                </div>
              </button>

              <!-- Collapsible Card Body -->
              <div data-topic-body="${card.id}" class="${isOpen ? '' : 'hidden'} px-4 pb-5 pt-3 sm:px-6 sm:pb-6 border-t border-slate-100 dark:border-slate-800/80">
                ${quickBarHtml}
                ${bodyParts.join('\n')}
              </div>
            </div>`);
          });

          if (renderedCards.length === 0) return;

          // If standalone H2 card (e.g. Introduction, A Final Note), render card directly without redundant H2 banner
          if (chapter.cards.length === 1 && chapter.cards[0].isStandaloneH2) {
            outputSections.push(`<div class="space-y-2.5">${renderedCards.join('\n')}</div>`);
            return;
          }

          const chapterCardIds = chapter.cards.map(c => c.id);
          const allChapterOpen = chapterCardIds.every(id => forceAutoExpand || state.expandedTopics.has(id));
          const introHtml = (!q && !starredOnly && chapter.introBlocks.length > 0)
            ? `<div class="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1">${chapter.introBlocks.map(b => formatInlineMarkdown(b.text)).join(' ')}</div>`
            : '';

          outputSections.push(`<div class="space-y-3">
            <div id="${chapter.slug}" class="scroll-mt-24 flex items-end justify-between gap-3 px-1 pt-2 border-b border-slate-200/80 dark:border-slate-800 pb-2">
              <div>
                <div class="text-[11px] font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">Chapter</div>
                <h2 class="!m-0 !p-0 !border-0 text-base sm:text-lg font-extrabold text-slate-900 dark:text-white">
                  ${formatInlineMarkdown(chapter.title)}
                </h2>
                ${introHtml}
              </div>
              <button type="button" data-toggle-chapter="${escapeHtml(chapter.category)}"
                class="px-2.5 py-1 rounded-lg text-xs font-semibold text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition shrink-0">
                ${allChapterOpen ? 'Collapse Chapter' : `Expand (${renderedCards.length})`}
              </button>
            </div>
            <div class="space-y-2.5">
              ${renderedCards.join('\n')}
            </div>
          </div>`);
        });

        const counterEl = document.getElementById('notes-topic-counter');
        if (counterEl) {
          counterEl.textContent = `${visibleTopicCount} topic${visibleTopicCount === 1 ? '' : 's'}`;
        }

        if (outputSections.length === 0) {
          container.innerHTML = `<div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 py-12 px-4 text-center space-y-3">
            <div class="w-12 h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
              <i class="ph ph-magnifying-glass text-2xl"></i>
            </div>
            <h3 class="font-bold text-base">No Matching Topics Found</h3>
            <p class="text-xs sm:text-sm text-slate-500 max-w-md mx-auto">
              ${starredOnly
                ? 'You have no starred concepts in this section yet. Switch back to "Show Full Notes", expand a topic card, and tap ⭐ next to any concept!'
                : 'Try broadening your search keyword or switching to All Chapters.'}
            </p>
          </div>`;
        } else {
          container.innerHTML = outputSections.join('\n');
        }
      }

      // Fast single-card expand/collapse without re-rendering the entire Study Notes list
      function toggleSingleTopicCardDom(cardId, forceOpen) {
        const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : !state.expandedTopics.has(cardId);
        if (shouldOpen) {
          state.expandedTopics.add(cardId);
        } else {
          state.expandedTopics.delete(cardId);
        }

        const cardEl = document.querySelector(`[data-topic-card="${cardId}"]`);
        if (!cardEl) {
          renderStudyNotes();
          return;
        }
        const btn = cardEl.querySelector(`[data-toggle-topic="${cardId}"]`);
        const body = cardEl.querySelector(`[data-topic-body="${cardId}"]`);
        const caret = cardEl.querySelector('.topic-caret-icon');
        const preview = cardEl.querySelector('.topic-subpreview');
        const badgeIconWrap = btn?.querySelector('span');

        btn?.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
        body?.classList.toggle('hidden', !shouldOpen);
        caret?.classList.toggle('rotate-180', shouldOpen);
        caret?.classList.toggle('text-indigo-600', shouldOpen);
        caret?.classList.toggle('dark:text-indigo-400', shouldOpen);
        preview?.classList.toggle('hidden', shouldOpen);

        if (badgeIconWrap) {
          badgeIconWrap.className = `mt-0.5 w-7 h-7 rounded-xl flex items-center justify-center shrink-0 transition ${shouldOpen
            ? 'bg-indigo-600 text-white'
            : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 group-hover:bg-indigo-50 dark:group-hover:bg-indigo-950/60 group-hover:text-indigo-600 dark:group-hover:text-indigo-400'}`;
          badgeIconWrap.innerHTML = `<i class="ph-bold ${shouldOpen ? 'ph-book-open-text' : 'ph-folder-Notch'} text-sm"></i>`;
        }

        cardEl.className = `scroll-mt-24 rounded-2xl bg-white dark:bg-slate-900 border transition-all duration-150 ${shouldOpen
          ? 'border-indigo-300 dark:border-indigo-700/80 shadow-sm ring-1 ring-indigo-500/10'
          : 'border-slate-200/85 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-slate-700 shadow-2xs'}`;
      }

      // =========================================================================
      // 6. CONCEPT MATCHING ENGINE (5-Pair Board + 4-Choice Straightener)
      // =========================================================================
      function shuffleArray(arr) {
        const copy = arr.slice();
        for (let i = copy.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return copy;
      }

      function getFilteredMatchPool() {
        return state.concepts.filter(c => {
          if (state.matchWeakOnly && !state.starredIds.has(c.id)) return false;
          if (state.matchCategory !== 'ALL' && c.category !== state.matchCategory) return false;
          if (state.matchSubtopic !== 'ALL' && (c.topic || c.subtopic) !== state.matchSubtopic) return false;
          return true;
        });
      }

      function updateMatchScoreboard() {
        const streakEl = document.getElementById('match-streak-count');
        const accEl = document.getElementById('match-accuracy-stat');
        if (streakEl) streakEl.textContent = `${state.streak} 🔥`;
        if (accEl) {
          const pct = state.attempts === 0 ? 100 : Math.round((state.correctHits / state.attempts) * 100);
          accEl.textContent = `${pct}%`;
        }
      }

      function updateMatchPoolStats() {
        const pool = getFilteredMatchPool();
        const poolEl = document.getElementById('match-pool-count');
        if (poolEl) poolEl.textContent = `${pool.length} concept${pool.length === 1 ? '' : 's'}`;

        const weakPill = document.getElementById('match-weak-toggle-pill');
        const weakBtn = document.getElementById('match-weak-only-btn');
        if (weakPill && weakBtn) {
          if (state.matchWeakOnly) {
            weakPill.textContent = 'ON';
            weakPill.className = 'px-2 py-0.5 text-[11px] rounded-full bg-amber-500 text-white font-bold';
            weakBtn.classList.add('border-amber-400', 'bg-amber-500/10');
          } else {
            weakPill.textContent = 'OFF';
            weakPill.className = 'px-2 py-0.5 text-[11px] rounded-full bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300';
            weakBtn.classList.remove('border-amber-400', 'bg-amber-500/10');
          }
        }

        const autoPill = document.getElementById('auto-star-pill');
        if (autoPill) {
          autoPill.textContent = state.autoStarMistakes ? 'ON' : 'OFF';
          autoPill.className = state.autoStarMistakes
            ? 'px-2 py-0.5 text-[11px] rounded-full bg-indigo-600 text-white font-bold'
            : 'px-2 py-0.5 text-[11px] rounded-full bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300';
        }
      }

      function startNewMatchRound() {
        updateMatchPoolStats();
        const pool = getFilteredMatchPool();
        const emptyBox = document.getElementById('match-empty-state');
        const pairBox = document.getElementById('pair-match-container');
        const quizBox = document.getElementById('quiz-match-container');
        const dirBtn = document.getElementById('quiz-direction-btn');

        if (pool.length === 0) {
          emptyBox?.classList.remove('hidden');
          pairBox?.classList.add('hidden');
          quizBox?.classList.add('hidden');
          dirBtn?.classList.add('hidden');
          return;
        }

        emptyBox?.classList.add('hidden');

        if (state.matchSubMode === 'pairs') {
          pairBox?.classList.remove('hidden');
          quizBox?.classList.add('hidden');
          dirBtn?.classList.add('hidden');
          dirBtn?.classList.remove('inline-flex');
          setupPairRound(pool);
        } else {
          pairBox?.classList.add('hidden');
          quizBox?.classList.remove('hidden');
          dirBtn?.classList.remove('hidden');
          dirBtn?.classList.add('inline-flex');
          setupQuizQuestion(pool);
        }
      }

      // ---------------- SUB-MODE A: 5-PAIR TAP-TO-MATCH BOARD ----------------
      function setupPairRound(pool) {
        // Deduplicate by lowercase term within a single 5-card board so no ambiguous duplicate terms appear
        const shuffled = shuffleArray(pool);
        const picked = [];
        const usedTerms = new Set();
        for (const item of shuffled) {
          const key = item.term.toLowerCase();
          if (!usedTerms.has(key)) {
            usedTerms.add(key);
            picked.push(item);
          }
          if (picked.length === 5) break;
        }

        state.pairRound = picked;
        state.shuffledDefs = shuffleArray(picked);
        state.selectedTermId = null;
        state.selectedDefId = null;
        state.matchedPairIds = new Set();
        state.wrongTermId = null;
        state.wrongDefId = null;

        hidePairBanner();
        renderPairBoard();
      }

      function hidePairBanner() {
        const banner = document.getElementById('pair-feedback-banner');
        if (banner) {
          banner.classList.add('hidden');
          banner.innerHTML = '';
        }
      }

      function showPairBanner(html, isSuccess) {
        const banner = document.getElementById('pair-feedback-banner');
        if (!banner) return;
        banner.className = isSuccess
          ? 'p-3.5 rounded-2xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 text-xs sm:text-sm flex flex-wrap items-center justify-between gap-3'
          : 'p-3.5 rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 text-xs sm:text-sm flex flex-wrap items-center justify-between gap-3';
        banner.innerHTML = html;
      }

      function renderPairBoard() {
        const termsList = document.getElementById('pair-terms-list');
        const defsList = document.getElementById('pair-defs-list');
        const remLabel = document.getElementById('pairs-remaining-label');
        if (!termsList || !defsList) return;

        const total = state.pairRound.length;
        const done = state.matchedPairIds.size;
        if (remLabel) remLabel.textContent = `${done} / ${total} matched`;

        termsList.innerHTML = state.pairRound.map(item => {
          const matched = state.matchedPairIds.has(item.id);
          const selected = state.selectedTermId === item.id;
          const wrong = state.wrongTermId === item.id;
          const starred = state.starredIds.has(item.id);

          let cardStyle = 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-indigo-400';
          if (matched) {
            cardStyle = 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800/70 opacity-60 pointer-events-none';
          } else if (wrong) {
            cardStyle = 'bg-rose-50 dark:bg-rose-950/50 border-rose-500 animate-shake';
          } else if (selected) {
            cardStyle = 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-600 ring-2 ring-indigo-500/30';
          }

          return `<div class="rounded-2xl border-2 p-3.5 transition flex items-center justify-between gap-2 shadow-2xs ${cardStyle}">
            <button type="button" data-pair-term="${item.id}" ${matched ? 'disabled' : ''} class="flex-1 text-left min-w-0">
              <div class="text-[11px] font-medium text-slate-400 truncate">${escapeHtml(item.subtopic || item.category)}</div>
              <div class="font-bold text-sm sm:text-base text-slate-900 dark:text-white break-words">${escapeHtml(item.term)}</div>
            </button>
            <div class="flex items-center gap-1 shrink-0">
              ${matched ? '<i class="ph-fill ph-check-circle text-emerald-500 text-lg"></i>' : ''}
              <button type="button" data-star-id="${item.id}" title="Toggle Weak Point" class="p-1.5 rounded-lg hover:bg-amber-500/15">
                ${starred
                  ? '<i class="ph-fill ph-star text-amber-500 text-base"></i>'
                  : '<i class="ph ph-star text-slate-400 hover:text-amber-500 text-base"></i>'}
              </button>
            </div>
          </div>`;
        }).join('');

        defsList.innerHTML = state.shuffledDefs.map(item => {
          const matched = state.matchedPairIds.has(item.id);
          const selected = state.selectedDefId === item.id;
          const wrong = state.wrongDefId === item.id;

          let cardStyle = 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-indigo-400';
          if (matched) {
            cardStyle = 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800/70 opacity-60 pointer-events-none';
          } else if (wrong) {
            cardStyle = 'bg-rose-50 dark:bg-rose-950/50 border-rose-500 animate-shake';
          } else if (selected) {
            cardStyle = 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-600 ring-2 ring-indigo-500/30';
          }

          return `<button type="button" data-pair-def="${item.id}" ${matched ? 'disabled' : ''}
            class="w-full text-left rounded-2xl border-2 p-3.5 sm:p-4 transition shadow-2xs ${cardStyle}">
            <div class="text-xs sm:text-sm leading-relaxed text-slate-700 dark:text-slate-200">
              ${matched
                ? `<span class="inline-flex items-center gap-1 font-bold text-emerald-700 dark:text-emerald-400 mr-1.5"><i class="ph-fill ph-check-circle"></i> ${escapeHtml(item.term)}:</span> ${formatInlineMarkdown(item.definition)}`
                : maskConceptInDefinition(item.definition, item.term)}
            </div>
          </button>`;
        }).join('');
      }

      function handlePairSelection(type, id) {
        if (state.matchedPairIds.has(id)) return;
        state.wrongTermId = null;
        state.wrongDefId = null;

        if (type === 'term') {
          state.selectedTermId = state.selectedTermId === id ? null : id;
        } else {
          state.selectedDefId = state.selectedDefId === id ? null : id;
        }

        if (state.selectedTermId && state.selectedDefId) {
          state.attempts++;
          const termObj = state.conceptMap.get(state.selectedTermId);

          if (state.selectedTermId === state.selectedDefId) {
            state.correctHits++;
            state.streak++;
            state.matchedPairIds.add(state.selectedTermId);
            state.selectedTermId = null;
            state.selectedDefId = null;
            updateMatchScoreboard();
            renderPairBoard();

            if (state.matchedPairIds.size === state.pairRound.length) {
              showPairBanner(
                `<div class="flex items-center gap-2 font-semibold">
                  <i class="ph-fill ph-confetti text-lg"></i>
                  <span>Board Cleared! All ${state.pairRound.length} definitions straightened out.</span>
                </div>
                <button type="button" id="banner-next-round-btn" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs transition">
                  Next 5 Pairs →
                </button>`,
                true
              );
            } else {
              hidePairBanner();
            }
          } else {
            // Mismatch!
            state.streak = 0;
            const missedId = state.selectedTermId;
            state.wrongTermId = state.selectedTermId;
            state.wrongDefId = state.selectedDefId;
            state.selectedTermId = null;
            state.selectedDefId = null;

            if (state.autoStarMistakes && missedId && !state.starredIds.has(missedId)) {
              state.starredIds.add(missedId);
              saveStars();
            }

            updateMatchScoreboard();
            renderPairBoard();

            if (termObj) {
              const isStarred = state.starredIds.has(termObj.id);
              showPairBanner(
                `<div>
                  <strong>Not quite!</strong> Check the exact scope/purpose of <strong>${escapeHtml(termObj.term)}</strong>.
                  ${state.autoStarMistakes ? '<span class="ml-1 text-xs opacity-80">(Auto-starred ⭐ for review)</span>' : ''}
                </div>
                ${!isStarred
                  ? `<button type="button" data-star-id="${termObj.id}" class="px-3 py-1 rounded-xl bg-amber-500 text-white font-semibold text-xs shrink-0">⭐ Mark Weak Point</button>`
                  : ''}`,
                false
              );
            }

            setTimeout(() => {
              state.wrongTermId = null;
              state.wrongDefId = null;
              renderPairBoard();
            }, 550);
          }
        } else {
          renderPairBoard();
        }
      }

      // ---------------- SUB-MODE B: 4-CHOICE DEFINITION STRAIGHTENER ----------------
      function setupQuizQuestion(pool) {
        const target = pool[Math.floor(Math.random() * pool.length)];
        state.currentQuizItem = target;
        state.quizAnswered = false;

        // Prioritize distractors from the SAME subtopic -> topic -> category so definitions are genuinely tricky!
        const sameSubtopic = state.concepts.filter(c => c.id !== target.id && c.term.toLowerCase() !== target.term.toLowerCase() && c.subtopic === target.subtopic);
        const sameTopic = state.concepts.filter(c => c.id !== target.id && c.term.toLowerCase() !== target.term.toLowerCase() && c.topic === target.topic);
        const sameCat = state.concepts.filter(c => c.id !== target.id && c.term.toLowerCase() !== target.term.toLowerCase() && c.category === target.category);
        const globalRest = state.concepts.filter(c => c.id !== target.id && c.term.toLowerCase() !== target.term.toLowerCase());

        const distractorBuckets = [
          shuffleArray(sameSubtopic),
          shuffleArray(sameTopic),
          shuffleArray(sameCat),
          shuffleArray(globalRest)
        ];

        const distractors = [];
        const usedNames = new Set([target.term.toLowerCase()]);

        for (const bucket of distractorBuckets) {
          for (const cand of bucket) {
            const key = cand.term.toLowerCase();
            if (!usedNames.has(key)) {
              usedNames.add(key);
              distractors.push(cand);
            }
            if (distractors.length === 3) break;
          }
          if (distractors.length === 3) break;
        }

        state.quizOptions = shuffleArray([target, ...distractors]);
        renderQuizCard();
      }

      function syncQuizStarButton() {
        const item = state.currentQuizItem;
        if (!item) return;
        const starred = state.starredIds.has(item.id);
        const icon = document.getElementById('quiz-star-icon');
        const text = document.getElementById('quiz-star-text');
        const btn = document.getElementById('quiz-star-btn');
        if (icon) icon.className = starred ? 'ph-fill ph-star text-amber-500 text-base' : 'ph ph-star text-slate-400 text-base';
        if (text) text.textContent = starred ? 'Starred Weak Point' : 'Star Weak Point';
        if (btn) btn.classList.toggle('border-amber-400', starred);
      }

      function renderQuizCard() {
        const item = state.currentQuizItem;
        if (!item) return;

        const breadcrumb = document.getElementById('quiz-breadcrumb');
        const parentBadge = document.getElementById('quiz-parent-badge');
        const promptLabel = document.getElementById('quiz-prompt-label');
        const promptBody = document.getElementById('quiz-prompt-body');
        const optionsGrid = document.getElementById('quiz-options-grid');
        const feedbackBox = document.getElementById('quiz-feedback-box');

        if (breadcrumb) breadcrumb.textContent = `${item.category}${item.subtopic && item.subtopic !== item.category ? ' • ' + item.subtopic : ''}`;
        if (parentBadge) {
          if (item.parentConcept && item.parentConcept !== item.subtopic) {
            parentBadge.textContent = item.parentConcept;
            parentBadge.classList.remove('hidden');
          } else {
            parentBadge.classList.add('hidden');
          }
        }

        syncQuizStarButton();
        feedbackBox?.classList.add('hidden');

        if (state.quizDirection === 'def2term') {
          if (promptLabel) promptLabel.textContent = 'Which concept matches this definition / scenario?';
          if (promptBody) promptBody.innerHTML = maskConceptInDefinition(item.definition, item.term);
          if (optionsGrid) {
            optionsGrid.innerHTML = state.quizOptions.map((opt, idx) => {
              const letter = ['A', 'B', 'C', 'D'][idx] || '';
              return `<button type="button" data-quiz-opt="${opt.id}"
                class="quiz-opt-btn w-full text-left p-3.5 sm:p-4 rounded-2xl border-2 border-slate-200 dark:border-slate-800 hover:border-indigo-500 bg-white dark:bg-slate-900 transition flex items-center gap-3">
                <span class="w-7 h-7 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold flex items-center justify-center shrink-0">${letter}</span>
                <span class="font-semibold text-sm sm:text-base text-slate-800 dark:text-slate-100">${escapeHtml(opt.term)}</span>
              </button>`;
            }).join('');
          }
        } else {
          if (promptLabel) promptLabel.textContent = 'Select the accurate definition for this concept:';
          if (promptBody) promptBody.innerHTML = `<span class="text-lg sm:text-xl font-extrabold text-indigo-600 dark:text-indigo-400">${escapeHtml(item.term)}</span>`;
          if (optionsGrid) {
            optionsGrid.innerHTML = state.quizOptions.map((opt, idx) => {
              const letter = ['A', 'B', 'C', 'D'][idx] || '';
              return `<button type="button" data-quiz-opt="${opt.id}"
                class="quiz-opt-btn w-full text-left p-3.5 sm:p-4 rounded-2xl border-2 border-slate-200 dark:border-slate-800 hover:border-indigo-500 bg-white dark:bg-slate-900 transition flex items-start gap-3">
                <span class="w-7 h-7 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">${letter}</span>
                <span class="text-xs sm:text-sm leading-relaxed text-slate-700 dark:text-slate-200">${maskConceptInDefinition(opt.definition, opt.term)}</span>
              </button>`;
            }).join('');
          }
        }
      }

      function handleQuizAnswer(chosenId) {
        if (state.quizAnswered || !state.currentQuizItem) return;
        state.quizAnswered = true;
        state.attempts++;

        const target = state.currentQuizItem;
        const isCorrect = chosenId === target.id;
        if (isCorrect) {
          state.correctHits++;
          state.streak++;
        } else {
          state.streak = 0;
          if (state.autoStarMistakes && !state.starredIds.has(target.id)) {
            state.starredIds.add(target.id);
            saveStars();
            syncQuizStarButton();
          }
        }
        updateMatchScoreboard();

        document.querySelectorAll('.quiz-opt-btn').forEach(btn => {
          const optId = btn.getAttribute('data-quiz-opt');
          btn.disabled = true;
          if (optId === target.id) {
            btn.classList.remove('border-slate-200', 'dark:border-slate-800');
            btn.classList.add('border-emerald-500', 'bg-emerald-50/80', 'dark:bg-emerald-950/40');
          } else if (optId === chosenId && !isCorrect) {
            btn.classList.remove('border-slate-200', 'dark:border-slate-800');
            btn.classList.add('border-rose-500', 'bg-rose-50/80', 'dark:bg-rose-950/40', 'animate-shake');
          } else {
            btn.classList.add('opacity-55');
          }
        });

        const feedbackBox = document.getElementById('quiz-feedback-box');
        if (feedbackBox) {
          const chosenObj = state.conceptMap.get(chosenId);
          feedbackBox.classList.remove('hidden');
          feedbackBox.className = isCorrect
            ? 'p-4 rounded-2xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200 text-xs sm:text-sm space-y-1.5'
            : 'p-4 rounded-2xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 text-rose-900 dark:text-rose-200 text-xs sm:text-sm space-y-2';

          feedbackBox.innerHTML = isCorrect
            ? `<div class="font-bold flex items-center gap-1.5"><i class="ph-fill ph-check-circle text-emerald-500 text-base"></i> Spot on! — ${escapeHtml(target.term)}</div>
               <div class="text-slate-700 dark:text-slate-300">${formatInlineMarkdown(target.definition)}</div>`
            : `<div class="font-bold flex items-center gap-1.5"><i class="ph-fill ph-warning-circle text-rose-500 text-base"></i> Straighten the Distinction:</div>
               <div><strong>Correct (${escapeHtml(target.term)}):</strong> ${formatInlineMarkdown(target.definition)}</div>
               ${chosenObj ? `<div class="pt-1 border-t border-rose-200/60 dark:border-rose-800/60 opacity-90"><strong>You picked (${escapeHtml(chosenObj.term)}):</strong> ${formatInlineMarkdown(chosenObj.definition)}</div>` : ''}`;
        }
      }

      // =========================================================================
      // 7. WEAK POINTS REFRESH HUB & 3D FLASHCARD DECK
      // =========================================================================
      function renderWeakPointsHub() {
        const listContainer = document.getElementById('weak-list-container');
        const fcPanel = document.getElementById('weak-flashcard-panel');
        if (!listContainer) return;

        const starredList = getActiveStarredConcepts();
        const q = state.weakSearch.trim().toLowerCase();
        const filtered = starredList.filter(c =>
          !q ||
          c.term.toLowerCase().includes(q) ||
          c.definition.toLowerCase().includes(q) ||
          c.category.toLowerCase().includes(q)
        );

        // Update Flashcard Deck if open
        if (state.flashcardOpen && starredList.length > 0) {
          fcPanel?.classList.remove('hidden');
          renderFlashcardItem(starredList);
        } else {
          fcPanel?.classList.add('hidden');
        }

        if (starredList.length === 0) {
          listContainer.innerHTML = `<div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-8 sm:p-12 text-center space-y-4">
            <div class="w-14 h-14 rounded-2xl bg-amber-500/15 text-amber-500 flex items-center justify-center mx-auto">
              <i class="ph-fill ph-star text-3xl"></i>
            </div>
            <h3 class="font-bold text-base sm:text-lg">Your Weak Points List is Empty</h3>
            <p class="text-xs sm:text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              Tap the <strong>⭐ icon</strong> next to any concept, sub-bullet, or table row in <strong>Study Notes</strong>, or click <strong>"Star Common Exam Traps"</strong> above to preload tricky PMP concept pairs!
            </p>
          </div>`;
          return;
        }

        if (filtered.length === 0) {
          listContainer.innerHTML = `<p class="text-center py-8 text-sm text-slate-400">No starred concepts match "${escapeHtml(state.weakSearch)}".</p>`;
          return;
        }

        // Group starred items by Category
        const groups = new Map();
        filtered.forEach(item => {
          if (!groups.has(item.category)) groups.set(item.category, []);
          groups.get(item.category).push(item);
        });

        const groupHtml = [];
        groups.forEach((items, category) => {
          groupHtml.push(`<div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 overflow-hidden shadow-2xs">
            <div class="px-4 sm:px-5 py-3 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200/70 dark:border-slate-800 flex items-center justify-between">
              <h3 class="font-bold text-xs sm:text-sm text-slate-800 dark:text-slate-100">${escapeHtml(category)}</h3>
              <span class="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-xs font-bold">${items.length} ⭐</span>
            </div>
            <div class="divide-y divide-slate-100 dark:divide-slate-800">
              ${items.map(item => `<div class="p-4 sm:px-5 flex items-start justify-between gap-3 hover:bg-slate-50/60 dark:hover:bg-slate-800/30 transition">
                <div class="space-y-1 min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="font-bold text-sm sm:text-base text-slate-900 dark:text-white">${escapeHtml(item.term)}</span>
                    ${item.subtopic && item.subtopic !== category
                      ? `<span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">${escapeHtml(item.subtopic)}</span>`
                      : ''}
                    ${item.parentConcept && item.parentConcept !== item.subtopic
                      ? `<span class="px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/60 text-[11px] text-indigo-600 dark:text-indigo-400">↳ ${escapeHtml(item.parentConcept)}</span>`
                      : ''}
                  </div>
                  <div class="text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">${formatInlineMarkdown(item.definition)}</div>
                </div>
                <button type="button" data-star-id="${item.id}" title="Remove from Weak Points"
                  class="p-2 rounded-xl bg-amber-500/10 hover:bg-rose-500/15 text-amber-500 hover:text-rose-500 transition shrink-0">
                  <i class="ph-fill ph-star text-base"></i>
                </button>
              </div>`).join('')}
            </div>
          </div>`);
        });

        listContainer.innerHTML = groupHtml.join('\n');
      }

      function renderFlashcardItem(starredList) {
        if (!starredList || starredList.length === 0) return;
        if (state.flashcardIndex >= starredList.length) state.flashcardIndex = 0;
        if (state.flashcardIndex < 0) state.flashcardIndex = starredList.length - 1;

        const card = starredList[state.flashcardIndex];
        const idxLabel = document.getElementById('fc-index-label');
        const frontCat = document.getElementById('fc-front-cat');
        const frontParent = document.getElementById('fc-front-parent');
        const frontTerm = document.getElementById('fc-front-term');
        const backTerm = document.getElementById('fc-back-term');
        const backDef = document.getElementById('fc-back-def');
        const inner = document.getElementById('flashcard-inner');

        if (idxLabel) idxLabel.textContent = `${state.flashcardIndex + 1} / ${starredList.length}`;
        if (frontCat) frontCat.textContent = `${card.category} • ${card.subtopic}`;
        if (frontParent) frontParent.textContent = card.parentConcept && card.parentConcept !== card.subtopic ? card.parentConcept : '';
        if (frontTerm) frontTerm.textContent = card.term;
        if (backTerm) backTerm.textContent = card.term;
        if (backDef) backDef.innerHTML = formatInlineMarkdown(card.definition);
        if (inner) inner.classList.toggle('flip-card-flipped', state.flashcardFlipped);
      }

      function seedCommonExamTraps() {
        const trapKeywords = [
          'scope creep', 'gold plating', 'monitor & control scope', 'validate scope',
          'resource levelling', 'resource smoothing', 'schedule fast tracking', 'schedule crashing',
          'contingency reserves', 'management reserves', 'free float', 'total float',
          'change management plan', 'configuration management plan', 'dod (definition of done)', 'dor (definition of ready)'
        ];
        let added = 0;
        state.concepts.forEach(c => {
          const low = c.term.toLowerCase();
          if (trapKeywords.some(k => low.includes(k)) && !state.starredIds.has(c.id)) {
            state.starredIds.add(c.id);
            added++;
          }
        });
        saveStars();
        renderWeakPointsHub();
        renderStudyNotes();
        showToast(added > 0 ? `⭐ Starred ${added} classic PMP exam traps!` : 'Exam traps already starred!');
      }

      // =========================================================================
      // 8. PC <-> MOBILE JSON SYNC & GITHUB PAGES 4-FILE EXPORT
      // =========================================================================
      function openSyncModal() {
        const modal = document.getElementById('sync-modal');
        const textarea = document.getElementById('sync-json-textarea');
        const statusMsg = document.getElementById('sync-status-msg');
        if (!modal || !textarea) return;

        statusMsg?.classList.add('hidden');
        const payload = {
          app: 'md-study-hub',
          docTitle: state.docTitle,
          exportedAt: new Date().toISOString(),
          starredIds: Array.from(state.starredIds),
          starredTerms: getActiveStarredConcepts().map(c => c.term)
        };
        textarea.value = JSON.stringify(payload, null, 2);
        modal.classList.remove('hidden');
        modal.classList.add('flex');
      }

      function importSyncPayload() {
        const textarea = document.getElementById('sync-json-textarea');
        const statusMsg = document.getElementById('sync-status-msg');
        if (!textarea || !statusMsg) return;

        try {
          const parsed = JSON.parse(textarea.value.trim());
          let importedCount = 0;

          if (Array.isArray(parsed)) {
            parsed.forEach(id => {
              if (state.conceptMap.has(id)) {
                state.starredIds.add(id);
                importedCount++;
              }
            });
          } else if (parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed.starredIds)) {
              parsed.starredIds.forEach(id => {
                if (state.conceptMap.has(id)) {
                  state.starredIds.add(id);
                  importedCount++;
                }
              });
            }
            // Fallback match by term name in case slight markdown edits shifted hash IDs
            if (Array.isArray(parsed.starredTerms)) {
              const termSet = new Set(parsed.starredTerms.map(t => String(t).toLowerCase()));
              state.concepts.forEach(c => {
                if (termSet.has(c.term.toLowerCase()) && !state.starredIds.has(c.id)) {
                  state.starredIds.add(c.id);
                  importedCount++;
                }
              });
            }
          }

          saveStars();
          renderStudyNotes();
          renderWeakPointsHub();
          statusMsg.className = 'text-xs font-semibold px-3 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300';
          statusMsg.textContent = `✓ Synced! ${getActiveStarredConcepts().length} active starred concepts ready.`;
          statusMsg.classList.remove('hidden');
          showToast('Synced Weak Points!');
        } catch (err) {
          statusMsg.className = 'text-xs font-semibold px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300';
          statusMsg.textContent = 'Invalid JSON sync payload. Please paste a valid export string.';
          statusMsg.classList.remove('hidden');
        }
      }

      function triggerDownload(filename, content, mimeType) {
        const blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      function buildSeparatedIndexHtml() {
        const docClone = document.documentElement.cloneNode(true);
        // Replace inline #app-styles with external ./style.css link
        const styleEl = docClone.querySelector('#app-styles');
        if (styleEl) {
          const linkEl = document.createElement('link');
          linkEl.rel = 'stylesheet';
          linkEl.href = './style.css';
          styleEl.replaceWith(linkEl);
        }
        // Remove embedded fallback markdown (since GitHub Pages fetches ./note.md directly)
        const fallbackMd = docClone.querySelector('#fallback-markdown');
        if (fallbackMd) fallbackMd.remove();

        // Clear dynamically rendered runtime DOM inside containers so index.html is crisp & tiny
        ['toc-tree', 'markdown-render-container', 'pair-terms-list', 'pair-defs-list', 'quiz-options-grid', 'weak-list-container'].forEach(id => {
          const el = docClone.querySelector(`#${id}`);
          if (el) el.innerHTML = '';
        });

        // Replace inline #app-logic with external ./app.js script
        const logicEl = docClone.querySelector('#app-logic');
        if (logicEl) {
          const extScript = document.createElement('script');
          extScript.src = './app.js';
          extScript.defer = true;
          logicEl.replaceWith(extScript);
        }

        return '<!DOCTYPE html>\n' + docClone.outerHTML;
      }

      function exportGitHubFile(fileType) {
        if (fileType === 'note.md') {
          triggerDownload('note.md', state.rawMarkdown, 'text/markdown;charset=utf-8');
        } else if (fileType === 'style.css') {
          const css = document.getElementById('app-styles')?.textContent || '';
          triggerDownload('style.css', css.trim() + '\n', 'text/css;charset=utf-8');
        } else if (fileType === 'app.js') {
          const js = document.getElementById('app-logic')?.textContent || '';
          triggerDownload('app.js', js.trim() + '\n', 'application/javascript;charset=utf-8');
        } else if (fileType === 'index.html') {
          triggerDownload('index.html', buildSeparatedIndexHtml(), 'text/html;charset=utf-8');
        }
        showToast(`Downloaded ${fileType}`);
      }

      // =========================================================================
      // 9. NAVIGATION, THEME & EVENT LISTENERS
      // =========================================================================
      function switchView(viewName) {
        state.activeView = viewName;
        ['notes', 'match', 'weak'].forEach(v => {
          const sec = document.getElementById(`view-${v}`);
          if (sec) sec.classList.toggle('hidden', v !== viewName);
        });

        document.querySelectorAll('.nav-tab-btn').forEach(btn => {
          const isTarget = btn.getAttribute('data-nav') === viewName;
          if (btn.closest('header')) {
            btn.className = isTarget
              ? 'nav-tab-btn px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition flex items-center gap-1.5 bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
              : 'nav-tab-btn px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition flex items-center gap-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white';
          } else {
            btn.className = isTarget
              ? 'nav-tab-btn py-1.5 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-bold transition bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400'
              : 'nav-tab-btn py-1.5 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold transition text-slate-500 dark:text-slate-400';
          }
        });

        if (viewName === 'match') {
          startNewMatchRound();
        } else if (viewName === 'weak') {
          renderWeakPointsHub();
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }

      function syncThemeIcon() {
        const icon = document.getElementById('theme-icon');
        if (!icon) return;
        const isDark = document.documentElement.classList.contains('dark');
        icon.className = isDark ? 'ph-bold ph-sun text-lg text-amber-400' : 'ph-bold ph-moon text-lg';
      }

      function toggleMobileToc(open) {
        const sidebar = document.getElementById('toc-sidebar');
        const backdrop = document.getElementById('toc-backdrop');
        if (!sidebar || !backdrop) return;
        if (open) {
          sidebar.classList.remove('-translate-x-full');
          backdrop.classList.remove('hidden');
        } else {
          sidebar.classList.add('-translate-x-full');
          backdrop.classList.add('hidden');
        }
      }

      function copyTextSafe(text) {
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(text).catch(() => fallbackExecCopy(text));
        } else {
          fallbackExecCopy(text);
        }
      }

      function fallbackExecCopy(text) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
        } catch (e) {
          console.warn('Copy fallback error:', e);
        }
        document.body.removeChild(ta);
      }

      function applyMarkdownSource(rawText, sourceLabel) {
        const parsed = parseMarkdownAndExtractConcepts(rawText);
        state.rawMarkdown = parsed.cleanMd;
        state.sourceName = sourceLabel || 'note.md';
        state.docTitle = parsed.docTitle;
        state.blocks = parsed.blocks;
        state.headings = parsed.headings;
        state.concepts = parsed.concepts;
        state.conceptMap = parsed.conceptMap;

        const titleEl = document.getElementById('app-doc-title');
        if (titleEl) titleEl.textContent = state.docTitle;

        const srcLabelEl = document.getElementById('md-source-label');
        if (srcLabelEl) srcLabelEl.textContent = state.sourceName;

        const totalConceptsEl = document.getElementById('header-concept-count');
        if (totalConceptsEl) totalConceptsEl.textContent = String(state.concepts.length);

        const sidebarMasteryEl = document.getElementById('sidebar-mastery-stat');
        if (sidebarMasteryEl) sidebarMasteryEl.textContent = `${state.concepts.length} items`;

        populateCategoryDropdowns();
        renderTocTree();
        updateAllStarCounters();
        renderStudyNotes();
        if (state.activeView === 'match') startNewMatchRound();
        if (state.activeView === 'weak') renderWeakPointsHub();
      }

      async function loadInitialMarkdown() {
        // 1. Try fetching external ./note.md (works automatically when hosted on GitHub Pages)
        try {
          const resp = await fetch('./note.md', { cache: 'no-cache' });
          if (resp.ok) {
            const text = await resp.text();
            if (text && text.trim().length > 50) {
              applyMarkdownSource(text, 'note.md (live)');
              return;
            }
          }
        } catch (err) {
          // Expected when running from single-file preview or file:// protocol; use embedded note.md
        }

        // 2. Fallback to embedded complete PMP note.md
        const embedded = document.getElementById('fallback-markdown')?.textContent || '';
        applyMarkdownSource(embedded, 'note.md');
      }

      function bindEvents() {
        // Navigation Tabs
        document.querySelectorAll('.nav-tab-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            const target = btn.getAttribute('data-nav');
            if (target) switchView(target);
          });
        });

        // Theme Toggle
        document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
          const isDark = document.documentElement.classList.toggle('dark');
          try {
            localStorage.setItem(STORAGE_KEYS.THEME, isDark ? 'dark' : 'light');
          } catch (e) {}
          syncThemeIcon();
        });

        // Mobile TOC Drawer
        document.getElementById('mobile-toc-btn')?.addEventListener('click', () => toggleMobileToc(true));
        document.getElementById('close-toc-btn')?.addEventListener('click', () => toggleMobileToc(false));
        document.getElementById('toc-backdrop')?.addEventListener('click', () => toggleMobileToc(false));

        // TOC Search & Section Jump
        document.getElementById('toc-filter-input')?.addEventListener('input', renderTocTree);
        document.getElementById('toc-tree')?.addEventListener('click', e => {
          const btn = e.target.closest('[data-toc-slug]');
          if (!btn) return;
          const slug = btn.getAttribute('data-toc-slug');
          const cat = btn.getAttribute('data-toc-cat');
          toggleMobileToc(false);

          if (state.activeView !== 'notes') switchView('notes');
          if (state.notesCategory !== 'ALL' && state.notesCategory !== cat) {
            state.notesCategory = 'ALL';
            const sel = document.getElementById('notes-category-select');
            if (sel) sel.value = 'ALL';
            renderStudyNotes();
          }
          if (state.notesStarredOnly) {
            state.notesStarredOnly = false;
            syncNotesFilterButtons();
            renderStudyNotes();
          }

          setTimeout(() => {
            // Auto-expand the parent Topic Card if jumping to a collapsed H3 or H4 heading!
            const parentCardId = state.slugToCardId.get(slug);
            if (parentCardId && !state.expandedTopics.has(parentCardId)) {
              toggleSingleTopicCardDom(parentCardId, true);
            }
            const targetEl = document.getElementById(slug);
            if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 40);
        });

        // Sidebar Quick Shortcuts
        document.getElementById('sidebar-quick-weak-match')?.addEventListener('click', () => {
          toggleMobileToc(false);
          state.matchWeakOnly = true;
          state.matchCategory = 'ALL';
          state.matchSubtopic = 'ALL';
          populateCategoryDropdowns();
          switchView('match');
        });

        document.getElementById('sidebar-quick-quiz')?.addEventListener('click', () => {
          toggleMobileToc(false);
          state.matchWeakOnly = false;
          switchView('match');
        });

        // Switch / Upload Custom .md File
        const fileInput = document.getElementById('md-file-input');
        document.getElementById('upload-md-btn')?.addEventListener('click', () => fileInput?.click());
        fileInput?.addEventListener('change', e => {
          const file = e.target.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = ev => {
            const content = String(ev.target?.result || '');
            if (content.trim()) {
              applyMarkdownSource(content, file.name);
              showToast(`Loaded ${file.name} (${state.concepts.length} concepts)`);
            }
          };
          reader.readAsText(file);
          fileInput.value = '';
        });

        // Study Notes Search & Filters
        const notesSearch = document.getElementById('notes-search-input');
        const clearSearchBtn = document.getElementById('clear-notes-search');
        notesSearch?.addEventListener('input', () => {
          state.notesSearch = notesSearch.value;
          clearSearchBtn?.classList.toggle('hidden', !state.notesSearch);
          renderStudyNotes();
        });
        clearSearchBtn?.addEventListener('click', () => {
          if (!notesSearch) return;
          notesSearch.value = '';
          state.notesSearch = '';
          clearSearchBtn.classList.add('hidden');
          renderStudyNotes();
        });

        document.getElementById('notes-category-select')?.addEventListener('change', e => {
          state.notesCategory = e.target.value;
          renderStudyNotes();
        });

        function syncNotesFilterButtons() {
          const allBtn = document.getElementById('notes-filter-all-btn');
          const starBtn = document.getElementById('notes-filter-starred-btn');
          if (!allBtn || !starBtn) return;
          if (state.notesStarredOnly) {
            allBtn.className = 'px-3 py-1.5 rounded-lg font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 transition';
            starBtn.className = 'px-3 py-1.5 rounded-lg font-semibold bg-amber-500 text-white transition flex items-center gap-1.5';
          } else {
            allBtn.className = 'px-3 py-1.5 rounded-lg font-semibold bg-indigo-600 text-white transition';
            starBtn.className = 'px-3 py-1.5 rounded-lg font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-amber-500/15 transition flex items-center gap-1.5';
          }
        }

        document.getElementById('notes-filter-all-btn')?.addEventListener('click', () => {
          state.notesStarredOnly = false;
          syncNotesFilterButtons();
          renderStudyNotes();
        });
        document.getElementById('notes-filter-starred-btn')?.addEventListener('click', () => {
          state.notesStarredOnly = true;
          syncNotesFilterButtons();
          renderStudyNotes();
        });

        // Expand All / Collapse All Topic Cards
        document.getElementById('expand-all-topics-btn')?.addEventListener('click', () => {
          state.allTopicCardIds.forEach(id => state.expandedTopics.add(id));
          renderStudyNotes();
        });
        document.getElementById('collapse-all-topics-btn')?.addEventListener('click', () => {
          state.expandedTopics.clear();
          renderStudyNotes();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        });

        // Global Delegated Click Handler for Topic Accordions, Inline Star Buttons, Pair Cards & Quiz Options
        document.addEventListener('click', e => {
          const toggleTopicBtn = e.target.closest('[data-toggle-topic]');
          if (toggleTopicBtn) {
            const cardId = toggleTopicBtn.getAttribute('data-toggle-topic');
            if (cardId) toggleSingleTopicCardDom(cardId);
            return;
          }

          const toggleChapterBtn = e.target.closest('[data-toggle-chapter]');
          if (toggleChapterBtn) {
            const cat = toggleChapterBtn.getAttribute('data-toggle-chapter');
            const { chapters } = buildTopicCardHierarchy();
            const ch = chapters.find(c => c.category === cat);
            if (ch) {
              const allOpen = ch.cards.every(c => state.expandedTopics.has(c.id));
              ch.cards.forEach(c => {
                if (allOpen) state.expandedTopics.delete(c.id);
                else state.expandedTopics.add(c.id);
              });
              renderStudyNotes();
            }
            return;
          }

          const subJumpBtn = e.target.closest('[data-sub-jump]');
          if (subJumpBtn) {
            const slug = subJumpBtn.getAttribute('data-sub-jump');
            const el = slug ? document.getElementById(slug) : null;
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
          }

          const practiceTopicBtn = e.target.closest('[data-practice-cat]');
          if (practiceTopicBtn) {
            const cat = practiceTopicBtn.getAttribute('data-practice-cat') || 'ALL';
            const topKey = practiceTopicBtn.getAttribute('data-practice-topic') || 'ALL';
            state.matchWeakOnly = false;
            state.matchCategory = cat;
            populateCategoryDropdowns();
            const subSel = document.getElementById('match-subtopic-select');
            const hasOption = subSel && Array.from(subSel.options).some(o => o.value === topKey);
            state.matchSubtopic = hasOption ? topKey : 'ALL';
            if (subSel) subSel.value = state.matchSubtopic;
            switchView('match');
            return;
          }

          const starBtn = e.target.closest('[data-star-id]');
          if (starBtn) {
            e.stopPropagation();
            const cid = starBtn.getAttribute('data-star-id');
            toggleConceptStar(cid, false);
            if (state.activeView === 'match' && state.matchSubMode === 'pairs') {
              renderPairBoard();
            }
            return;
          }

          const pairTermBtn = e.target.closest('[data-pair-term]');
          if (pairTermBtn) {
            handlePairSelection('term', pairTermBtn.getAttribute('data-pair-term'));
            return;
          }

          const pairDefBtn = e.target.closest('[data-pair-def]');
          if (pairDefBtn) {
            handlePairSelection('def', pairDefBtn.getAttribute('data-pair-def'));
            return;
          }

          if (e.target.closest('#banner-next-round-btn')) {
            startNewMatchRound();
            return;
          }

          const quizOptBtn = e.target.closest('[data-quiz-opt]');
          if (quizOptBtn) {
            handleQuizAnswer(quizOptBtn.getAttribute('data-quiz-opt'));
            return;
          }

          const closeModalBtn = e.target.closest('[data-close-modal]');
          if (closeModalBtn) {
            const modalId = closeModalBtn.getAttribute('data-close-modal');
            const m = document.getElementById(modalId);
            m?.classList.add('hidden');
            m?.classList.remove('flex');
            return;
          }

          const exportBtn = e.target.closest('[data-export-file]');
          if (exportBtn) {
            exportGitHubFile(exportBtn.getAttribute('data-export-file'));
          }
        });

        // Concept Matching Sub-mode & Filters
        const pairsBtn = document.getElementById('submode-pairs-btn');
        const quizBtn = document.getElementById('submode-quiz-btn');
        function syncSubmodeButtons() {
          if (!pairsBtn || !quizBtn) return;
          if (state.matchSubMode === 'pairs') {
            pairsBtn.className = 'px-3.5 py-2 rounded-lg text-xs sm:text-sm font-semibold transition flex items-center gap-1.5 bg-white dark:bg-slate-900 shadow-xs text-indigo-600 dark:text-indigo-400';
            quizBtn.className = 'px-3.5 py-2 rounded-lg text-xs sm:text-sm font-semibold transition flex items-center gap-1.5 text-slate-600 dark:text-slate-300';
          } else {
            quizBtn.className = 'px-3.5 py-2 rounded-lg text-xs sm:text-sm font-semibold transition flex items-center gap-1.5 bg-white dark:bg-slate-900 shadow-xs text-indigo-600 dark:text-indigo-400';
            pairsBtn.className = 'px-3.5 py-2 rounded-lg text-xs sm:text-sm font-semibold transition flex items-center gap-1.5 text-slate-600 dark:text-slate-300';
          }
        }

        pairsBtn?.addEventListener('click', () => {
          state.matchSubMode = 'pairs';
          syncSubmodeButtons();
          startNewMatchRound();
        });
        quizBtn?.addEventListener('click', () => {
          state.matchSubMode = 'quiz';
          syncSubmodeButtons();
          startNewMatchRound();
        });

        document.getElementById('match-topic-select')?.addEventListener('change', e => {
          state.matchCategory = e.target.value;
          state.matchSubtopic = 'ALL';
          populateMatchSubtopics();
          startNewMatchRound();
        });

        document.getElementById('match-subtopic-select')?.addEventListener('change', e => {
          state.matchSubtopic = e.target.value;
          startNewMatchRound();
        });

        document.getElementById('match-weak-only-btn')?.addEventListener('click', () => {
          state.matchWeakOnly = !state.matchWeakOnly;
          startNewMatchRound();
        });

        document.getElementById('disable-weak-filter-btn')?.addEventListener('click', () => {
          state.matchWeakOnly = false;
          startNewMatchRound();
        });

        document.getElementById('auto-star-wrong-btn')?.addEventListener('click', () => {
          state.autoStarMistakes = !state.autoStarMistakes;
          try {
            localStorage.setItem(STORAGE_KEYS.AUTO_STAR, String(state.autoStarMistakes));
          } catch (e) {}
          updateMatchPoolStats();
        });

        document.getElementById('quiz-direction-btn')?.addEventListener('click', () => {
          state.quizDirection = state.quizDirection === 'def2term' ? 'term2def' : 'def2term';
          const lbl = document.getElementById('quiz-direction-label');
          if (lbl) {
            lbl.textContent = state.quizDirection === 'def2term'
              ? 'Mode: Definition → Pick Term'
              : 'Mode: Term → Pick Definition';
          }
          startNewMatchRound();
        });

        document.getElementById('new-round-btn')?.addEventListener('click', startNewMatchRound);
        document.getElementById('quiz-next-btn')?.addEventListener('click', startNewMatchRound);
        document.getElementById('quiz-star-btn')?.addEventListener('click', () => {
          if (state.currentQuizItem) toggleConceptStar(state.currentQuizItem.id, false);
        });

        // Weak Points Hub Controls & Flashcard Flip
        document.getElementById('weak-flip-mode-btn')?.addEventListener('click', () => {
          if (getActiveStarredConcepts().length === 0) {
            showToast('Star some weak points first or click "Star Common Exam Traps"!');
            return;
          }
          state.flashcardOpen = !state.flashcardOpen;
          state.flashcardFlipped = false;
          renderWeakPointsHub();
        });

        document.getElementById('close-flashcard-btn')?.addEventListener('click', () => {
          state.flashcardOpen = false;
          renderWeakPointsHub();
        });

        document.getElementById('flashcard-stage')?.addEventListener('click', () => {
          state.flashcardFlipped = !state.flashcardFlipped;
          renderFlashcardItem(getActiveStarredConcepts());
        });

        document.getElementById('fc-prev-btn')?.addEventListener('click', () => {
          state.flashcardIndex--;
          state.flashcardFlipped = false;
          renderFlashcardItem(getActiveStarredConcepts());
        });

        document.getElementById('fc-next-btn')?.addEventListener('click', () => {
          state.flashcardIndex++;
          state.flashcardFlipped = false;
          renderFlashcardItem(getActiveStarredConcepts());
        });

        document.getElementById('fc-keep-star-btn')?.addEventListener('click', () => {
          state.flashcardIndex++;
          state.flashcardFlipped = false;
          renderFlashcardItem(getActiveStarredConcepts());
        });

        document.getElementById('fc-mastered-btn')?.addEventListener('click', () => {
          const list = getActiveStarredConcepts();
          const current = list[state.flashcardIndex];
          if (current) {
            state.starredIds.delete(current.id);
            saveStars();
            state.flashcardFlipped = false;
            showToast(`Mastered "${current.term}"!`);
            renderWeakPointsHub();
            renderStudyNotes();
          }
        });

        document.getElementById('weak-start-match-btn')?.addEventListener('click', () => {
          if (getActiveStarredConcepts().length === 0) {
            showToast('Star at least 1 concept first!');
            return;
          }
          state.matchWeakOnly = true;
          state.matchCategory = 'ALL';
          state.matchSubtopic = 'ALL';
          populateCategoryDropdowns();
          switchView('match');
        });

        document.getElementById('weak-search-input')?.addEventListener('input', e => {
          state.weakSearch = e.target.value;
          renderWeakPointsHub();
        });

        document.getElementById('seed-recommended-stars-btn')?.addEventListener('click', seedCommonExamTraps);

        // Sync Modal & GitHub Export Modal
        document.getElementById('open-sync-btn')?.addEventListener('click', openSyncModal);
        document.getElementById('weak-sync-btn')?.addEventListener('click', openSyncModal);

        document.getElementById('copy-sync-btn')?.addEventListener('click', () => {
          const val = document.getElementById('sync-json-textarea')?.value || '';
          copyTextSafe(val);
          showToast('Copied Sync JSON to clipboard!');
        });

        document.getElementById('download-sync-btn')?.addEventListener('click', () => {
          const val = document.getElementById('sync-json-textarea')?.value || '';
          triggerDownload('pmp-weak-points-sync.json', val, 'application/json;charset=utf-8');
        });

        document.getElementById('import-sync-btn')?.addEventListener('click', importSyncPayload);

        document.getElementById('open-github-modal-btn')?.addEventListener('click', () => {
          const modal = document.getElementById('github-modal');
          modal?.classList.remove('hidden');
          modal?.classList.add('flex');
        });

        document.getElementById('download-all-github-btn')?.addEventListener('click', () => {
          ['index.html', 'style.css', 'app.js', 'note.md'].forEach((f, idx) => {
            setTimeout(() => exportGitHubFile(f), idx * 220);
          });
        });
      }

      // =========================================================================
      // 10. BOOTSTRAP ON WINDOW LOAD
      // =========================================================================
      window.addEventListener('DOMContentLoaded', () => {
        loadPersistedState();
        bindEvents();
        switchView('notes');
        loadInitialMarkdown();
      });
    })();
