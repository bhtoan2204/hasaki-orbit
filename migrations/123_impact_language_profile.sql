-- Coverage of cross-repository impact analysis: how many source files of each language a repository has at its
-- indexed commit, split by whether the contract recognisers read that language. A repository written in a language
-- nobody reads was "indexed, no contracts", which looked the same as "checked, nothing there".
ALTER TABLE impact_index_state ADD COLUMN languages jsonb NOT NULL DEFAULT '{}';
