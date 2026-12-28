// A 方案的点阵原稿。每两行像素共用一个字符行，空白透出终端底色。
import { parseColor } from "@earendil-works/pi-tui";

const wordmark = [
	"  XXXXX                  XX",
	" XXXXXXX                 XX",
	"XX     XX   XXXX     XXX XX   XXXX   XX    XX   >>",
	"XX         XXXXXX   XXXXXXX  XXXXXX  XX    XX    >>",
	"XX        XX    XX XX    XX XX    XX XX    XX     >>",
	"XX        XX    XX XX    XX XXXXXXXX XX    XX      >>",
	"XX        XX    XX XX    XX XXXXXXXX XX    XX      >>",
	"XX     XX XX    XX XX    XX XX       XX    XX     >>",
	" XXXXXXX   XXXXXX   XXXXXXX  XXXXXXX  XXXXXXX    >>",
	"  XXXXX     XXXX     XXX XX   XXXXX    XXX XX   >>",
	"                                           XX",
	"                                      XXXXXX",
	"                                      XXXXX",
	"",
];

const sunset = [
	"",
	"                                              *",
	"                            c                ***",
	"                                      *       *      c",
	"              c               **",
	"                            **",
	"                         c**             c",
	"                 *      **",
	"       c        ***           *",
	"                 *",
	"                     c          LLLLLL            c",
	"                               LLLLLLLL",
	"         *         W          SSSSSSSSSS     cccccc",
	"                  WWW        SSSSSSSSSSSSccccccc",
	"    c p     c    WWWWW ssssssSSSSSSSSSSSSS       c",
	"     ppp        WriWMiWsss  SSSSSSSSSSSSSS      c",
	"     ppp ssssrsWrrMMMMiW    SSSSSSSSSSSSSSss    cssi",
	"    sspsssisrrrirMMMMMMM    SSSSSS            scs iip",
	"    pppppiirMiMrMMMMMMMMM   SSSSSSSSSSSSSS    rrriippp",
	"    pppppMrMMpMMMMMMMMMMMMMM SSSSSSSSSSSSS   rrpiMMppp",
	"    spppMMMMpppMMMMMMMMMMMMMM     EEErEEE  rrrppMMsMpM",
	" p  pppppMMMpppMtMMMMMMMMMMMMMrEEEEErrrr  rrMpppttppppp",
	"ppppppppppMMMptttttMMMMMMMMMMMMrrEErrrrrrrMMppppptppppp",
	"ppptppppptMpppppttpttMMMMMMMMMMMrrrrrrrrMMMpppppppsppps",
	"tpsppppppptppppptppptttstttMMMMMMrrrrrrMMpMtpHpHpspppppt",
	"pppppppppptspppttppptttsttsttMMMMMMrrMMMppptpHpHpppppppp",
	"ppppppptstsppppptspttttsttsttstMMMMMMMMtpppspppppsppppps",
	"ppppppppppppspssppppptssststtstttMMMtttttpsppppppppppppp",
	"pppppppppppppppppppllllllllllllSSSSSSSlllpllpppppppppppp",
	"    MMpppppppppppppMMMMMMfffMMMMMMEEEEppppppppppppMMM",
	"pppppppppppppppppppfffsppssssSSSSSSSSpppppppppSpppppppp",
	"  pppppp   fff  pppppfffffffssssEEEsspssssssss ppppp",
	"     fppp      ff   ssssssssssssSSSSSSfffffpp E  pp",
	"                      ffff  ssEEEEsssss",
	"      ppp                   fff    SS    ff   pp",
	"                                   f",
	"                                 SS",
	"",
];

const colors = {
	"X": [parseColor("#F4F5F2"), parseColor("#14181B")], // ink
	">": [parseColor("#FFB865"), parseColor("#E86F16")], // accent
	"*": [parseColor("#B9DFF4"), parseColor("#4E889F")], // star
	"c": [parseColor("#365771"), parseColor("#B2D5E0")], // cloud
	"L": [parseColor("#FFE2A5"), parseColor("#FFCB72")], // light
	"W": [parseColor("#7FB7CA"), parseColor("#FAFBF6")], // snow
	"S": [parseColor("#FFB865"), parseColor("#FF942D")], // sun
	"p": [parseColor("#0E2334"), parseColor("#254355")], // pine
	"s": [parseColor("#142B3F"), parseColor("#C6E1EA")], // shade
	"r": [parseColor("#245276"), parseColor("#7EAFBF")], // ridge
	"i": [parseColor("#4685A3"), parseColor("#93C2CF")], // ice
	"M": [parseColor("#183B58"), parseColor("#5991A5")], // rocks
	"E": [parseColor("#F28039"), parseColor("#ED6726")], // ember
	"t": [parseColor("#274D67"), parseColor("#356078")], // spruce
	"H": [parseColor("#FFC77D"), parseColor("#ED7222")], // cabin
	"l": [parseColor("#275572"), parseColor("#B1D7E1")], // lake
	"f": [parseColor("#5588A5"), parseColor("#6D9FAE")], // foam
};

function pixels(rows, theme) {
	const mode = theme.appearance === "light" ? 1 : 0;
	const lines = [];
	for (let y = 0; y < rows.length; y += 2) {
		const top = rows[y];
		const bottom = rows[y + 1];
		const width = Math.max(top.length, bottom.length);
		let line = "";
		for (let x = 0; x < width;) {
			let end = x + 1;
			while (end < width && top[end] === top[x] && bottom[end] === bottom[x]) end++;
			const upper = colors[top[x]]?.[mode];
			const lower = colors[bottom[x]]?.[mode];
			const block = upper ? (upper === lower ? "█" : "▀") : lower ? "▄" : " ";
			const run = block.repeat(end - x);
			line += upper || lower
				? theme.style(run, { fg: upper ?? lower, bg: upper && upper !== lower ? lower : undefined })
				: run;
			x = end;
		}
		lines.push(line);
	}
	return lines;
}

export function welcomeArt(theme, panoramic) {
	return { logo: pixels(wordmark, theme), landscape: panoramic ? pixels(sunset, theme) : [] };
}
