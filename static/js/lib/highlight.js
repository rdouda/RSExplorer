// A small regex-based syntax highlighter. Not a parser: good enough to make code readable.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const words = (s) => new Set(s.split(' '));

/** Beyond this many characters code is shown plain, so typing stays quick. */
export const MAX_HIGHLIGHT = 300_000;

/* -------------------------------- pieces ---------------------------------- */

// An unclosed comment or string runs to the end of the text (`$` alone would stop at the line end).
const END = '$(?![\\s\\S])';
const span = (a, b) => `${a}[\\s\\S]*?(?:${b}|${END})`;
const C_BLOCK = span('\\/\\*', '\\*\\/');
const SLASH = '\\/\\/[^\\n]*';
const HASH = '#[^\\n]*';
const SPACED_HASH = '(?<![^\\s;(])#[^\\n]*';   // not `$#`, `${#x}` or `a#b`
const DQ = '"(?:\\\\.|[^"\\\\\\n])*"?';
const SQ = "'(?:\\\\.|[^'\\\\\\n])*'?";
const CHAR = "'(?:\\\\[^'\\n]{1,8}|[^'\\\\\\n])'"; // leaves Rust lifetimes and Haskell primes alone
const BQ = '`(?:\\\\[\\s\\S]|[^`\\\\])*`?';
const TRIPLE = [span('"""', '"""'), span("'''", "'''")];
// A `/` that follows an operator starts a regular expression; after a name or number it divides.
const JS_RE = '\\/(?<=(?:^|[=(,:;!&|?{}\\[]|\\breturn)[ \\t]*\\/)(?![*\\/])(?:\\\\.|\\[(?:\\\\.|[^\\]\\\\\\n]){0,100}\\]|[^\\/\\\\\\n\\[]){1,200}\\/[dgimsuvy]*';
const NUM = '\\b\\d(?:\\w|\\.\\d)*';
const WORD = '[A-Za-z_\\u00c0-\\uffff][\\w\\u00c0-\\uffff]*';
const WORD_JS = '[A-Za-z_$\\u00c0-\\uffff][\\w$\\u00c0-\\uffff]*';
const DASHED = '[A-Za-z_][\\w-]*';
const VAR = '\\$(?:\\{[^}\\n]*\\}|[\\w:]+|[#@?*!$])';
const ANNOTATION = '@[A-Za-z_][\\w.]*';
const PREPROC = '^[ \\t]*#[ \\t]*[a-z]+';

/** A language: rules are tried in order, `[class, pattern]`; `w` is a word to look up. */
function lang(label, o) {
  const { comments = [], strings = [], before = [], after = [], kw = '', word = WORD, ci = false } = o;
  const rules = [...before];
  if (comments.length) rules.push(['c', comments.join('|')]);
  if (strings.length) rules.push(['s', strings.join('|')]);
  rules.push(...after);
  if (o.numbers !== false) rules.push(['n', NUM]);
  if (word) rules.push(['w', word]);
  return { label, rules, kw: words(ci ? kw.toLowerCase() : kw), ci, calls: o.calls !== false, caps: o.caps !== false };
}
const cLike = (label, kw, o = {}) => lang(label, { comments: [C_BLOCK, SLASH], strings: [DQ, SQ], kw, ...o });

/* ------------------------------- languages -------------------------------- */

const JS = 'async await break case catch class const continue debugger default delete do else export extends false finally for from function get if import in instanceof let new null of return set static super switch this throw true try typeof undefined var void while with yield';
const TS = JS + ' abstract any as asserts bigint boolean declare enum implements infer interface is keyof module namespace never number object override private protected public readonly satisfies string symbol type unique unknown';
const C = 'auto bool break case char const continue default do double else enum extern false float for goto if inline int long NULL register restrict return short signed sizeof static struct switch true typedef union unsigned void volatile while size_t';
const CPP = C + ' alignas alignof and catch class concept consteval constexpr constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export final friend mutable namespace new noexcept not nullptr operator or override private protected public reinterpret_cast requires static_assert static_cast template this throw try typeid typename using virtual wchar_t';

const L = {
  js: cLike('JavaScript', JS, { strings: [DQ, SQ, BQ], after: [['s', JS_RE]], word: WORD_JS }),
  ts: cLike('TypeScript', TS, { strings: [DQ, SQ, BQ], after: [['s', JS_RE], ['t', ANNOTATION]], word: WORD_JS }),
  c: cLike('C', C, { before: [['k', PREPROC]] }),
  cpp: cLike('C++', CPP, { before: [['k', PREPROC], ['s', span('R"\\(', '\\)"')]] }),
  objc: cLike('Objective-C', CPP + ' id nil self super BOOL YES NO', { before: [['k', PREPROC + '|@[a-z]+']] }),
  cs: cLike('C#', 'abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach get goto if implicit in init int interface internal is lock long namespace new null object operator out override params partial private protected public readonly record ref return sbyte sealed set short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile when where while with yield',
    { before: [['k', PREPROC], ['s', `${span('"""', '"""')}|[$@]{1,2}"(?:""|\\\\.|[^"\\\\])*"?`]] }),
  java: cLike('Java', 'abstract assert boolean break byte case catch char class const continue default do double else enum extends false final finally float for goto if implements import instanceof int interface long native new null package permits private protected public record return sealed short static strictfp super switch synchronized this throw throws transient true try var void volatile while yield',
    { strings: [TRIPLE[0], DQ, SQ], after: [['t', ANNOTATION]] }),
  kotlin: cLike('Kotlin', 'abstract actual as break by catch class companion const continue crossinline data do else enum expect external false final finally for fun if import in infix init inline inner interface internal is lateinit noinline null object open operator out override package private protected public reified return sealed super suspend tailrec this throw true try typealias val var vararg when where while',
    { strings: [TRIPLE[0], DQ, CHAR], after: [['t', ANNOTATION]] }),
  scala: cLike('Scala', 'abstract case catch class def do else enum export extends false final finally for forSome given if implicit import lazy match new null object override package private protected return sealed super then this throw trait true try type using val var while with yield',
    { strings: [TRIPLE[0], DQ, CHAR], after: [['t', ANNOTATION]] }),
  groovy: cLike('Groovy', 'abstract as assert break case catch class continue def default do else enum extends false final finally for if implements import in instanceof interface new null package private protected public return static super switch this throw throws trait true try var void while task apply plugins dependencies',
    { strings: [...TRIPLE, DQ, SQ] }),
  go: cLike('Go', 'append break cap case chan close const continue copy default defer delete else fallthrough false for func go goto if import interface iota len make map new nil package panic range recover return select struct switch true type var bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any',
    { strings: [DQ, CHAR, span('`', '`')] }),
  rs: cLike('Rust', 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop macro_rules match mod move mut pub ref return self Self static struct super trait true type unsafe use where while bool char str i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64',
    { strings: [span('\\bb?r##"', '"##'), span('\\bb?r#"', '"#'), 'b?"(?:\\\\[\\s\\S]|[^"\\\\])*"?', CHAR], before: [['a', '#!?\\[[^\\]\\n]*\\]']], after: [['f', '\\b[a-z_]\\w*!(?!=)']] }),
  swift: cLike('Swift', 'actor any as associatedtype async await break case catch class continue default defer deinit do else enum extension fallthrough false fileprivate final for func guard if import in init inout internal is lazy let mutating nil open operator override private protocol public repeat rethrows return self Self some static struct subscript super switch throw throws true try typealias var weak where while',
    { strings: [TRIPLE[0], DQ], after: [['t', ANNOTATION]] }),
  dart: cLike('Dart', 'abstract as assert async await base break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory false final finally for get hide if implements import in interface is late library mixin new null on operator part required rethrow return sealed set show static super switch sync this throw true try typedef var void when while with yield int double bool',
    { strings: [...TRIPLE, DQ, SQ], after: [['t', ANNOTATION]] }),
  php: cLike('PHP', 'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile enum extends false final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new null or print private protected public readonly require require_once return static switch throw trait true try unset use var while xor yield',
    { comments: [C_BLOCK, SLASH, '#(?!\\[)[^\\n]*'], after: [['t', '\\$\\w+']], before: [['k', '<\\?(?:php|=)?|\\?>']] }),
  zig: cLike('Zig', 'addrspace align allowzero and anyframe anytype asm async await break callconv catch comptime const continue defer else enum errdefer error export extern false fn for if inline linksection noalias noinline nosuspend null opaque or orelse packed pub resume return struct suspend switch test threadlocal true try undefined union unreachable usingnamespace var volatile while void bool u8 u16 u32 u64 usize i8 i16 i32 i64 isize f32 f64',
    { comments: [SLASH], strings: [DQ, CHAR, '\\\\\\\\[^\\n]*'], after: [['f', '@\\w+']] }),
  proto: cLike('Protocol Buffers', 'bool bytes double enum extend false fixed32 fixed64 float import int32 int64 map message oneof optional package repeated reserved returns rpc service sfixed32 sfixed64 sint32 sint64 stream string syntax true uint32 uint64 option'),
  graphql: lang('GraphQL', { comments: [HASH], strings: [TRIPLE[0], DQ], kw: 'directive enum extend false fragment implements input interface mutation null on query scalar schema subscription true type union', after: [['t', '\\$\\w+|@\\w+']] }),
  sol: cLike('Solidity', 'abstract address anonymous assembly bool break bytes bytes32 calldata catch constant constructor continue contract do else emit enum error event external fallback false for function if immutable import indexed interface internal is library mapping memory modifier new override payable pragma private public pure receive return returns revert storage string struct this throw true try uint uint8 uint256 int int256 unchecked using view virtual while'),
  shader: cLike('Shader', C + ' attribute bvec2 bvec3 bvec4 discard flat float2 float3 float4 highp in inout ivec2 ivec3 ivec4 layout lowp mat2 mat3 mat4 mediump out precision sampler2D samplerCube uniform varying vec2 vec3 vec4 cbuffer register Texture2D SamplerState', { before: [['k', PREPROC]] }),
  verilog: cLike('Verilog', 'always always_comb always_ff assign begin case casex casez default else end endcase endfunction endmodule endtask for forever function generate genvar if initial inout input integer localparam logic module negedge output parameter posedge reg repeat task while wire', { strings: [DQ] }),

  py: lang('Python', { comments: [HASH], strings: [...TRIPLE.map((t) => `(?:\\b[rRbBuUfF]{1,2})?${t}`), `(?:\\b[rRbBuUfF]{1,2})?(?:${DQ}|${SQ})`], after: [['t', '^[ \\t]*@[\\w.]+']],
    kw: 'and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self True try while with yield' }),
  rb: lang('Ruby', { comments: [span('^=begin', '^=end'), SPACED_HASH], strings: [DQ, SQ], after: [['t', '@{1,2}\\w+|\\$\\w+'], ['n', '(?<!:):[A-Za-z_]\\w*[?!]?']],
    kw: 'alias and attr_accessor attr_reader attr_writer begin break case class def defined do else elsif end ensure extend false for if include lambda module next nil not or private proc protected public puts raise redo require require_relative rescue retry return self super then true undef unless until when while yield' }),
  lua: lang('Lua', { comments: [span('--\\[\\[', '\\]\\]'), '--[^\\n]*'], strings: [span('\\[\\[', '\\]\\]'), DQ, SQ], kw: 'and break do else elseif end false for function goto if in local nil not or repeat return self then true until while' }),
  perl: lang('Perl', { comments: [span('^=\\w+', '^=cut'), SPACED_HASH], strings: [DQ, SQ], after: [['t', '[$@%]\\{?\\w+\\}?']],
    kw: 'and bless chomp cmp die do each else elsif eq for foreach gt if join keys last local lt my ne next not or our package print push qw redo ref require return shift split sub unless until use values while' }),
  r: lang('R', { comments: [HASH], strings: [DQ, SQ], kw: 'break else FALSE for function if in Inf library NA NaN next NULL repeat require return source TRUE while' }),
  julia: lang('Julia', { comments: [span('#=', '=#'), HASH], strings: [TRIPLE[0], DQ, CHAR], after: [['t', '@\\w+']],
    kw: 'abstract baremodule begin break catch const continue do else elseif end export false finally for function global if import in let local macro module mutable nothing primitive quote return struct true try type using where while' }),
  elixir: lang('Elixir', { comments: [HASH], strings: [...TRIPLE, DQ, SQ], after: [['t', '@\\w+'], ['n', '(?<!:):[A-Za-z_]\\w*[?!]?']],
    kw: 'after alias and case catch cond def defmacro defmodule defp defprotocol defimpl defstruct do else end false fn for if import in nil not or quote raise receive require rescue true try unless unquote use when with' }),
  erlang: lang('Erlang', { comments: ['%[^\\n]*'], strings: [DQ, SQ], before: [['k', '^-\\w+']], kw: 'after and andalso band begin bnot bor bsl bsr bxor case catch cond div end false fun if let not of or orelse receive rem true try when xor' }),
  haskell: lang('Haskell', { comments: [span('\\{-', '-\\}'), '--[^\\n]*'], strings: [DQ, CHAR], word: "[A-Za-z_][\\w']*", calls: false,
    kw: 'case class data default deriving do else False forall foreign if import in infix infixl infixr instance let module newtype of qualified then True type where' }),
  ocaml: lang('OCaml', { comments: [span('\\(\\*', '\\*\\)')], strings: [DQ, CHAR], word: "[A-Za-z_][\\w']*", calls: false,
    kw: 'and as assert begin class constraint do done downto else end exception external false for fun function functor if in include inherit initializer lazy let match method module mutable new nonrec object of open or private rec sig struct then to true try type val virtual when while with' }),
  fsharp: lang('F#', { comments: [span('\\(\\*', '\\*\\)'), SLASH], strings: [TRIPLE[0], DQ, CHAR], word: "[A-Za-z_][\\w']*", before: [['a', '\\[<[^\\n]*?>\\]']],
    kw: 'abstract and as assert async base begin class default delegate do done downcast downto elif else end exception extern false finally fixed for fun function global if in inherit inline interface internal lazy let match member module mutable namespace new not null of open or override private public rec return select static struct then to true try type upcast use val void when while with yield' }),
  clojure: lang('Clojure / Lisp', { comments: [';[^\\n]*'], strings: ['"(?:\\\\[\\s\\S]|[^"\\\\])*"?'], word: '[A-Za-z_*+!?<>=-][\\w*+!?<>=./-]*', calls: false, caps: false, after: [['n', ':[\\w./-]+']],
    kw: 'catch cond def defmacro defn defn- defprotocol defrecord defun do doseq false finally fn for if lambda let loop nil ns quote recur require setq throw true try use when' }),
  nim: lang('Nim', { comments: [span('#\\[', '\\]#'), HASH], strings: [TRIPLE[0], DQ, CHAR],
    kw: 'addr and as asm bind block break case cast concept const continue converter defer discard distinct div do elif else end enum except export false finally for from func if import in include interface is isnot iterator let macro method mixin mod nil not notin object of or out proc ptr raise ref return shl shr static template true try tuple type using var when while xor yield' }),
  nix: lang('Nix', { comments: [C_BLOCK, HASH], strings: [span("''", "''"), '"(?:\\\\[\\s\\S]|[^"\\\\])*"?'], word: DASHED, kw: 'assert else false if import in inherit let null or rec then true with' }),
  hcl: lang('Terraform', { comments: [C_BLOCK, SLASH, HASH], strings: [DQ], word: DASHED, after: [['a', '^[ \\t]*[\\w-]+(?=[ \\t]*=)']],
    kw: 'data dynamic false for for_each if in locals module null output provider resource terraform true variable' }),

  sh: lang('Shell', { comments: [SPACED_HASH], strings: ['"(?:\\\\[\\s\\S]|[^"\\\\])*"?', span("'", "'")], after: [['t', VAR]], word: DASHED, calls: false, caps: false,
    kw: 'alias break case cd continue declare do done echo elif else esac eval exec exit export false fi for function if in local printf read readonly return select set shift source test then trap true unset until while' }),
  ps: lang('PowerShell', { ci: true, comments: [span('<#', '#>'), SPACED_HASH], strings: [span('@"', '\\n"@'), span("@'", "\\n'@"), '"(?:`[\\s\\S]|[^"`])*"?', "'(?:''|[^'])*'?"], after: [['t', VAR], ['f', '\\b[A-Za-z]+-[A-Za-z]\\w*'], ['a', '(?<![\\w)\\]])-[A-Za-z]+']], word: DASHED, caps: false,
    kw: 'begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using while' }),
  bat: lang('Batch', { ci: true, before: [['c', '^[ \\t]*@?(?:rem\\b|::)[^\\n]*']], strings: ['"[^"\\n]*"?'], after: [['t', '%~?[\\w*]|%[^%\\s]+%|![^!\\s]+!'], ['f', '^[ \\t]*:\\w+']], word: DASHED, calls: false, caps: false,
    kw: 'assoc call cd chcp cls cmd copy defined del dir do echo else endlocal equ errorlevel exist exit for geq goto gtr if in leq lss md mkdir move neq not off on pause popd pushd rd ren rmdir set setlocal shift start title type' }),
  sql: lang('SQL', { ci: true, comments: [C_BLOCK, '--[^\\n]*'], strings: ["'(?:''|[^'])*'?", DQ],
    kw: 'add all alter and any as asc begin between bigint blob boolean by cascade case check column commit constraint create cross cursor date declare default delete desc distinct drop else end except exists foreign from full function grant group having if in index inner insert int integer intersect into is join key left like limit not null offset on or order outer primary procedure references revoke right rollback schema select set table text then timestamp transaction trigger union unique update using values varchar view when where with' }),
  asm: lang('Assembly', { ci: true, comments: [';[^\\n]*', C_BLOCK, SPACED_HASH + '(?!\\d)'], strings: [DQ, CHAR], after: [['f', '^[ \\t]*[.\\w$@]+:'], ['a', '%\\w+'], ['t', '(?<![\\w.])\\.\\w+']],
    kw: 'add and call cmp db dd dec div dq dw equ global imul inc int ja jae jb jbe je jg jge jl jle jmp jne jnz jz lea leave loop mov movsx movzx mul neg nop not or pop push ret sar section shl shr sub syscall test xor' }),

  json: lang('JSON', { comments: [C_BLOCK, SLASH], strings: [DQ], before: [['a', `"(?:\\\\.|[^"\\\\\\n])*"(?=[ \\t]*:)`]], kw: 'true false null', calls: false, caps: false }),
  yaml: lang('YAML', { before: [['a', '^[ \\t-]*[\\w.$/"\'][\\w .$/"\'-]{0,200}?(?=:(?:[ \\t]|$))']], comments: [SPACED_HASH], strings: [DQ, "(?<![\\w])'(?:''|[^'\\n])*'?"], after: [['t', '(?<![^\\s\\[,:-])[&*!][\\w./!-]+']], word: DASHED, calls: false, caps: false,
    kw: 'true false null yes no on off True False Null' }),
  toml: lang('TOML', { before: [['t', '^[ \\t]*\\[\\[?[^\\]\\n]*\\]\\]?'], ['a', '^[ \\t]*[\\w."\'-]+(?=[ \\t]*=)']], comments: [HASH], strings: [...TRIPLE, DQ, SQ], after: [['a', '(?<![\\w-])[\\w-]+(?=[ \\t]*=)']], word: DASHED, calls: false, caps: false, kw: 'true false' }),
  ini: lang('Configuration', { before: [['t', '^[ \\t]*\\[[^\\]\\n]*\\]'], ['c', '^[ \\t]*[#;!][^\\n]*'], ['a', '^[ \\t]*[^=:\\n\\[#; \\t][^=:\\n\\[#;]{0,200}?(?=[ \\t]*[=:])']], comments: ['(?<=[ \\t])[#;][^\\n]*'], strings: [DQ], word: DASHED, calls: false, caps: false,
    kw: 'true false null yes no on off True False' }),
  docker: lang('Dockerfile', { before: [['k', '^[ \\t]*(?:FROM|RUN|CMD|LABEL|MAINTAINER|EXPOSE|ENV|ADD|COPY|ENTRYPOINT|VOLUME|USER|WORKDIR|ARG|ONBUILD|STOPSIGNAL|HEALTHCHECK|SHELL)\\b'], ['c', '^[ \\t]*#[^\\n]*']], strings: [DQ, SQ], after: [['t', VAR], ['a', '(?<![\\w-])--[\\w-]+']], word: DASHED, calls: false, caps: false, kw: 'AS as' }),
  make: lang('Makefile', { comments: [SPACED_HASH], strings: [DQ, SQ], before: [['f', '^[\\w.%/$()-]+(?=[ \\t]*:(?!=))'], ['a', '^[ \\t]*[\\w.-]+(?=[ \\t]*[:+?]?=)']], after: [['t', '\\$[({][^)}\\n]*[)}]|\\$[@<^?*%+|]']], word: DASHED, calls: false, caps: false,
    kw: 'define else endef endif export ifdef ifeq ifndef ifneq include override unexport vpath' }),
  cmake: lang('CMake', { ci: true, comments: [HASH], strings: [DQ], after: [['t', '\\$(?:ENV|CACHE)?\\{[^}\\n]*\\}']], caps: false,
    kw: 'else elseif endforeach endfunction endif endmacro endwhile foreach function if macro return set while' }),
  ignore: lang('Ignore list', { before: [['c', '^[ \\t]*#[^\\n]*'], ['k', '^!']], word: '', numbers: false }),

  css: lang('CSS', { comments: [C_BLOCK, '(?<![^\\s;{}])\\/\\/[^\\n]*'], strings: [DQ, SQ], numbers: false, word: '',
    after: [['k', '@[\\w-]+|!important'], ['t', '\\$[\\w-]+'], ['a', '(?<![\\w-])[\\w-]+(?=[ \\t]*:(?![^;{}\\n]{0,200}\\{))'], ['n', '#[\\da-fA-F]{3,8}\\b|(?<![\\w-])-?(?:\\d*\\.)?\\d+(?:%|[a-z]+)?'], ['f', '(?<![\\w-])[\\w-]+(?=\\()']] }),
  html: lang('HTML', { before: [['c', `${span('<!--', '-->')}|<![^>\\n]*>`], ['t', '<\\/?[A-Za-z][\\w:.-]*|<\\?[\\w-]*|[\\/?]?>'], ['s', '"(?<=="|= ")[^"]*"?|\'(?<==\'|= \')[^\']*\'?'], ['a', '(?<![\\w:.@-])[A-Za-z_:@][\\w:.-]*(?=[ \\t]*=["\'{])'], ['n', '&#?\\w+;']], numbers: false, word: '' }),
  md: lang('Markdown', { before: [['c', span('<!--', '-->')], ['s', `${span('^[ \\t]*```', '^[ \\t]*```')}|\`[^\`\\n]+\``], ['k', '^#{1,6}[ \\t][^\\n]*'], ['c', '^[ \\t]*>[^\\n]*'], ['n', '^[ \\t]*(?:[-*+]|\\d+[.)])(?=[ \\t])'], ['a', '!?\\[[^\\]\\n]{0,200}\\]\\([^)\\n]{0,500}\\)'], ['t', '\\*\\*[^*\\n]+\\*\\*|__[^_\\n]+__']], numbers: false, word: '' }),
  diff: lang('Diff', { before: [['k', '^(?:@@|diff |index |\\+\\+\\+|---)[^\\n]*'], ['s', '^\\+[^\\n]*'], ['x', '^-[^\\n]*']], numbers: false, word: '' }),
};
L.xml = { ...L.html, label: 'XML' };
L.vue = { ...L.html, label: 'Vue' };
L.svelte = { ...L.html, label: 'Svelte' };

/* ------------------------------- detection -------------------------------- */

const EXT = {};
const map = (l, s) => s.split(' ').forEach((e) => { EXT[e] = l; });
map('js', 'js mjs cjs jsx javascript node'); map('ts', 'ts tsx mts cts typescript'); map('c', 'c'); map('cpp', 'cpp cc cxx hpp hh hxx h ino c++');
map('objc', 'm mm'); map('cs', 'cs csx csharp c#'); map('java', 'java'); map('kotlin', 'kt kts kotlin'); map('scala', 'scala sc sbt'); map('groovy', 'groovy gradle');
map('go', 'go golang'); map('rs', 'rs rust'); map('swift', 'swift'); map('dart', 'dart'); map('php', 'php phtml'); map('zig', 'zig'); map('proto', 'proto'); map('graphql', 'graphql gql');
map('sol', 'sol solidity'); map('shader', 'glsl vert frag geom comp hlsl fx shader wgsl cg metal'); map('verilog', 'v sv svh verilog');
map('py', 'py pyw pyi python'); map('rb', 'rb rake gemspec ruby'); map('lua', 'lua'); map('perl', 'pl pm perl'); map('r', 'r rmd'); map('julia', 'jl julia');
map('elixir', 'ex exs elixir'); map('erlang', 'erl hrl erlang'); map('haskell', 'hs haskell'); map('ocaml', 'ml mli ocaml'); map('fsharp', 'fs fsx fsi fsharp f#');
map('clojure', 'clj cljs cljc edn lisp el scm clojure'); map('nim', 'nim nims'); map('nix', 'nix'); map('hcl', 'tf tfvars hcl terraform');
map('sh', 'sh bash zsh fish ksh shell console'); map('ps', 'ps1 psm1 psd1 powershell pwsh'); map('bat', 'bat cmd batch'); map('sql', 'sql'); map('asm', 'asm s nasm');
map('json', 'json jsonc json5 ipynb webmanifest'); map('yaml', 'yaml yml'); map('toml', 'toml'); map('ini', 'ini cfg conf env properties editorconfig reg inf desktop service');
map('docker', 'dockerfile docker'); map('make', 'mk mak make makefile'); map('cmake', 'cmake'); map('css', 'css scss sass less');
map('html', 'html htm xhtml astro'); map('xml', 'xml svg plist xaml xsd xsl csproj vcxproj fsproj props targets resx manifest wxs'); map('vue', 'vue'); map('svelte', 'svelte');
map('md', 'md markdown mdx'); map('diff', 'diff patch');

const FILES = {
  dockerfile: 'docker', containerfile: 'docker', makefile: 'make', gnumakefile: 'make', 'cmakelists.txt': 'cmake', jenkinsfile: 'groovy',
  gemfile: 'rb', rakefile: 'rb', vagrantfile: 'rb', podfile: 'rb', '.bashrc': 'sh', '.bash_profile': 'sh', '.zshrc': 'sh', '.profile': 'sh',
  '.gitignore': 'ignore', '.gitattributes': 'ignore', '.dockerignore': 'ignore', '.npmignore': 'ignore', '.gitconfig': 'ini', '.gitmodules': 'ini', '.npmrc': 'ini',
  'cargo.lock': 'toml', 'poetry.lock': 'toml', '.babelrc': 'json', '.eslintrc': 'json', '.prettierrc': 'json', 'composer.lock': 'json',
};
const SHEBANG = [[/python/, 'py'], [/\b(?:ba|z|da|k)?sh\b/, 'sh'], [/\b(?:node|deno|bun)\b/, 'js'], [/ruby/, 'rb'], [/perl/, 'perl'], [/pwsh/, 'ps']];

const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : null);

/** The language of a file, from its name, its extension or its `#!` line. Null when unknown. */
export function languageOf(name, ext, code = '') {
  const file = (name || '').toLowerCase();
  const found = own(FILES, file) || own(EXT, (ext || '').toLowerCase())
    || (file.startsWith('dockerfile.') ? 'docker' : file.startsWith('.env.') ? 'ini' : null);
  if (found) return found;
  if (!code.startsWith('#!')) return null;
  const first = code.slice(0, 200).split('\n')[0];
  return SHEBANG.find(([rx]) => rx.test(first))?.[1] || null;
}
export const languageName = (id) => own(L, id)?.label || 'Plain text';

/* ------------------------------- colouring -------------------------------- */

const compiled = new Map();
function compile(cfg) {
  let c = compiled.get(cfg);
  if (!c) {
    // One capture group per rule; the patterns themselves only use groups that do not capture.
    c = new RegExp(cfg.rules.map(([, src]) => `(${src})`).join('|'), 'gm' + (cfg.ci ? 'i' : ''));
    compiled.set(cfg, c);
  }
  return c;
}

/** Calls `out(class, text)` for every piece of the code, in order. The class is '' for plain text. */
function scan(code, cfg, out) {
  const rx = compile(cfg), markup = cfg === L.html || cfg === L.vue || cfg === L.svelte;
  let at = 0, open = '';
  rx.lastIndex = 0;
  for (let m; (m = rx.exec(code));) {
    const s = m[0];
    if (!s) { rx.lastIndex++; continue; }
    let i = 1;
    while (m[i] === undefined) i++;
    let cls = cfg.rules[i - 1][0];
    if (cls === 'w') {
      const w = cfg.ci ? s.toLowerCase() : s;
      cls = cfg.kw.has(w) ? (/^(?:true|false|null|nil|none|undefined)$/i.test(s) ? 'n' : 'k')
        : cfg.calls && code[m.index + s.length] === '(' ? 'f'
          : cfg.caps && /^[A-Z][A-Za-z0-9]*[a-z]/.test(s) ? 't' : '';
    }
    if (m.index > at) out('', code.slice(at, m.index));
    out(cls, s);
    at = m.index + s.length;
    if (!markup || cls !== 't') continue;
    // What is between <script> or <style> and its end is another language.
    if (s[0] === '<') open = /^<(script|style)$/i.exec(s)?.[1].toLowerCase() || '';
    else if (open && s === '>') {
      const end = new RegExp(`</${open}`, 'ig');
      end.lastIndex = at;
      const stop = end.exec(code)?.index ?? code.length;
      const resume = rx.lastIndex;
      scan(code.slice(at, stop), open === 'style' ? L.css : L.js, out);
      rx.lastIndex = stop > at ? stop : resume;
      at = stop; open = '';
    }
  }
  if (at < code.length) out('', code.slice(at));
}

const wrap = (cls, s) => (cls ? `<span class="tk-${cls}">${esc(s)}</span>` : esc(s));
const configOf = (key, code) => (code.length > MAX_HIGHLIGHT ? null : own(L, key) || own(L, own(EXT, (key || '').toLowerCase())));

/** HTML for the code. `key` is a language from `languageOf`, an extension or a Markdown fence tag. */
export function highlight(code, key) {
  const cfg = configOf(key, code);
  if (!cfg) return esc(code);
  let out = '';
  scan(code, cfg, (cls, s) => { out += wrap(cls, s); });
  return out;
}

/** The same, as one piece of HTML per line, so an editor can redraw only the lines that changed. */
export function highlightLines(code, key) {
  const cfg = configOf(key, code);
  if (!cfg) return code.split('\n').map(esc);
  const lines = [''];
  scan(code, cfg, (cls, s) => {
    s.split('\n').forEach((part, i) => {
      if (i) lines.push('');
      if (part) lines[lines.length - 1] += wrap(cls, part);
    });
  });
  return lines;
}
