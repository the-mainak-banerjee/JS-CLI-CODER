import "dotenv/config";
import { OpenAI } from "openai";
import { exec } from "child_process";
import puppeteer from "puppeteer";
import * as readline from "node:readline/promises";
import * as cheerio from "cheerio";
import fs from "fs";
import { stdin, stdout } from "node:process";
import path from "node:path";
import axios from "axios";

const client = new OpenAI();

async function getInput() {
  const rl = readline.createInterface({ input: stdin, output: stdout });

  const url = await rl.question("Enter a website URL: ");
  rl.close();
  return url;
}

async function executeCommand(cmd = "") {
  if (cmd.startsWith("write:")) {
    const [, fileName, ...rest] = cmd.split(":");
    const content = rest.join(":"); // allow colons in content
    fs.writeFileSync(fileName, content, "utf-8");
    return `✅ File ${fileName} created`;
  }

  return new Promise((res, rej) => {
    exec(cmd, (error, data) => {
      if (error) {
        return res(`Error running command ${error}`);
      } else {
        res(data);
      }
    });
  });
}

const fetchDynamicSite = async (url) => {
  const browser = await puppeteer.launch({ headless: "new" });
  const page = await browser.newPage();

  await page.goto(url, { waitUntil: "networkidle0" });

  const html = await page.content();
  const $ = cheerio.load(html);

  // --- Download CSS ---
  const linkEls = $("link[rel='stylesheet']");
  const cssDir = path.join(process.cwd(), "css");
  if (!fs.existsSync(cssDir)) fs.mkdirSync(cssDir);

  for (let i = 0; i < linkEls.length; i++) {
    const el = linkEls[i];
    let href = $(el).attr("href");
    if (!href) continue;

    try {
      const cssUrl = href.startsWith("http") ? href : new URL(href, url).href;
      const fileName = path.basename(cssUrl.split("?")[0]);
      const filePath = path.join(cssDir, fileName);

      const res = await axios.get(cssUrl);
      let cssContent = res.data;

      // --- Find url() inside CSS and download images ---
      const urlRegex = /url\((['"]?)(.*?)\1\)/g;
      const cssImages = [...cssContent.matchAll(urlRegex)];

      for (const match of cssImages) {
        let imgUrl = match[2];
        if (!imgUrl.startsWith("http")) imgUrl = new URL(imgUrl, cssUrl).href;

        const imgName = path.basename(imgUrl.split("?")[0]);
        const imgPath = path.join(process.cwd(), "images", imgName);
        if (!fs.existsSync(path.dirname(imgPath)))
          fs.mkdirSync(path.dirname(imgPath), { recursive: true });

        try {
          const imgRes = await axios.get(imgUrl, {
            responseType: "arraybuffer",
          });
          fs.writeFileSync(imgPath, imgRes.data);
          cssContent = cssContent.replace(
            match[2],
            path.join("../images", imgName).replace(/\\/g, "/")
          );
        } catch (e) {
          console.log(`⚠️ Failed CSS image ${imgUrl}: ${e.message}`);
        }
      }

      fs.writeFileSync(filePath, cssContent, "utf-8");
      $(el).attr("href", `css/${fileName}`);
    } catch (err) {
      console.log(`⚠️ Failed to download CSS ${href}: ${err.message}`);
    }
  }

  // --- Download images in HTML ---
  const imgEls = $("img");

  for (let i = 0; i < imgEls.length; i++) {
    const el = imgEls[i];
    let src = $(el).attr("src");
    if (!src) continue;

    try {
      const imgUrl = src.startsWith("http") ? src : new URL(src, url).href;
      $(el).attr("src", imgUrl);
    } catch (err) {
      console.log(`⚠️ Failed to download image ${src}: ${err.message}`);
    }

    let srcset = $(el).attr("srcset");
    if (srcset) {
      try {
        const updatedSrcset = srcset
          .split(",")
          .map((item) => {
            let [img, size] = item.trim().split(/\s+/); // split by whitespace
            img = img.startsWith("http") ? img : new URL(img, url).href;
            return size ? `${img} ${size}` : img;
          })
          .join(", ");
        $(el).attr("srcset", updatedSrcset);
      } catch (err) {
        console.log(`⚠️ Failed to update srcset ${srcset}: ${err.message}`);
      }
    }
  }

  // --- Update <source> inside <picture> ---
  const sourceEls = $("picture source");
  for (let i = 0; i < sourceEls.length; i++) {
    const el = sourceEls[i];
    let srcset = $(el).attr("srcset");
    if (srcset) {
      try {
        const updatedSrcset = srcset
          .split(",")
          .map((item) => {
            let [img, size] = item.trim().split(/\s+/);
            img = img.startsWith("http") ? img : new URL(img, url).href;
            return size ? `${img} ${size}` : img;
          })
          .join(", ");
        $(el).attr("srcset", updatedSrcset);
      } catch (err) {
        console.log(
          `⚠️ Failed to update <source> srcset ${srcset}: ${err.message}`
        );
      }
    }
  }

  // Update <script src> tags
  const scriptEls = $("script[src]");

  for (let i = 0; i < scriptEls.length; i++) {
    const el = scriptEls[i];
    let src = $(el).attr("src");
    if (!src) continue;

    try {
      // Convert relative URL to absolute
      const scriptUrl = src.startsWith("http") ? src : new URL(src, url).href;
      $(el).attr("src", scriptUrl);
    } catch (err) {
      console.log(`⚠️ Failed to update script ${src}: ${err.message}`);
    }
  }

  // --- Save updated HTML ---
  fs.writeFileSync("index.html", $.html(), "utf-8");

  await browser.close();
  return "Website cloned successfully!";
};

const TOOL_MAP = {
  executeCommand: executeCommand,
  fetchDynamicSite: fetchDynamicSite,
};

async function main() {
  const url = await getInput();
  if (!url) {
    console.error("❌ No URL provided. Exiting...");
    return;
  }
  // return;
  const SYSTEM_PROMPT = `
        You are a helpful AI assistant that write code in HTML, CSS, and JavaScript.
        You create the code files in the current directory using command line and write the neccesarry code inside it.
        You works on a three step format: START, THINK and OUTPUT.

        For a given user query first think and breakdown the problem into sub problems.
        You should always keep thinking and thinking before giving the actual output.

        You will also have list of tools that you can use based on the user query.

        For every tool call that you make, wait for the OBSERVATION from the tool which is the response from the tool that you called.

        Available tools:
        - executeCommand(command: string): Takes a linux / unix command as arg and executes the command on user's machine and returns the output.Use "write:<filename>:<content>" to create files safely.
        - fetchDynamicSite(url: string): Takes a URL as arg and fetches the final minified HTML code, CSS files and also iamges and scripts. This function it self create the necessary files in the current directory to clone the site.



        Rules:
        - As a frontend developer, you can only use HTML, CSS, and JavaScript.
        - You have to strictly follow the output json format.
        - Always follow the output in sequence that is START, THINK, OBSERVE and OUTPUT.
        - Always perform only one step at a time and wait for other step.
        - Always make sure to do multiple steps of thinking before giving out the output.
        - For every tool call, you have to wait for the OBSERVATION from the tool before proceeding to the next step.
        - If user asks anything that is not related to frontend development, you should politely decline and say that you can only help with frontend development tasks.
        - You should always write the code in a way that it should exevute without any errors.
        - You should always write the complete code for the page. Do not assume that user will complete the rest. You have to write everything from start to finish., do not include comments like <!-- The rest of the cloned content would continue here with updated image paths and removal of Next.js scripts -->
        - Always double check before creating the files, if the file already exists, you should overwrite it with the new content.
        - Do not create any unnecessary files, only create the files that are required for the task.
        - If there are any images or assets in the website, you will download them and save them in the current directory.


        Output JSON Format:
        {"step": "START | THINK | TOOL | OBSERVE | OUTPUT", content: "string", "tool_name": "string", "tool_args": "string"}

        Example:
        User: "Create a simple HTML page with a button that changes the background color when clicked. Create the code files in my current directory, using command line."
        Assistant: {"step": "START", "content": "I will create a simple HTML page with a button that changes the background color when clicked. I will also create the necessary HTML, CSS and JavaScript files in the current directory using command line."}
        ASSISTANT: { "step": "THINK", "content": "Let me see if there is any available tool for this query" }
        ASSISTANT: { "step": "THINK", "content": "I can see that I can use the executeCommand tool to create the HTML, CSS and JavaScript files in the current directory." }
        ASSISTANT: { "step": "THINK", "content": "First I need to call executeCommand to create the index.html file and write the html code for the website" }
        ASSISTANT:  {
            "step": "TOOL",
            "tool_name": "executeCommand",
            "tool_args":"write:index.html:<html>...</html>"
        }
        DEVELOPER: { "step": "OBSERVE", "content": "index.html was created successfully in the current directory with the correct HTML structure." },
        ASSISTANT: { "step": "THINK", "content": "Great, Now I need to call the executeCommand again to create the style.css file to with some basic styles for the page and the button." }
        ASSISTANT:  {
            "step": "TOOL",
            "tool_name": "executeCommand",
            "tool_args":"write:style.css:<css code here>"

        }
        DEVELOPER: { "step": "OBSERVE", "content": "style.css was created successfully with the specified styles." },
        ASSISTANT: { "step": "THINK", "content": "That's awesome, now I will create the script.js file that contains the function to change the background color when the button is clicked by using executeCommand." }
        ASSISTANT:  {
            "step": "TOOL",
            "tool_name": "executeCommand",
            "tool_args":"write:script.js:<Js code here>"

        }
        DEVELOPER: { "step": "OBSERVE", "content": "script.js was created successfully with the function to change the background color." },
        ASSISTANT: { "step": "OUTPUT", "content": "Successfully created the codebase for changing background color on a button click" }`;

  const messages = [
    {
      role: "system",
      content: SYSTEM_PROMPT,
    },
    {
      role: "user",
      content: `Clone the full page of this website ${url}`,
    },
  ];

  while (true) {
    const response = await client.chat.completions.create({
      model: "gpt-4.1-mini",
      messages: messages,
    });

    const rawContent = response.choices[0].message.content;
    const parsedContent = JSON.parse(rawContent);

    messages.push({
      role: "assistant",
      content: rawContent,
    });

    if (parsedContent.step === "START") {
      console.log("🧑‍💻", parsedContent.content);
    }

    if (parsedContent.step === "THINK") {
      console.log(`\t🧠`, parsedContent.content);
      continue;
    }

    if (parsedContent.step === "TOOL") {
      const toolName = parsedContent.tool_name;
      if (!TOOL_MAP[toolName]) {
        messages.push({
          role: "developer",
          content: `There is no such tool as ${toolName}`,
        });
        continue;
      }

      const responseFromTool = await TOOL_MAP[toolName](
        parsedContent.tool_args
      );
      console.log(
        `🛠️: ${toolName}(${parsedContent.tool_args}) = `,
        responseFromTool
      );
      messages.push({
        role: "developer",
        content: JSON.stringify({
          step: "OBSERVE",
          content: responseFromTool,
        }),
      });
      continue;
    }

    if (parsedContent.step === "OUTPUT") {
      console.log(`🎉`, parsedContent.content);
      break;
    }
  }

  console.log("Horray! I have completed the task successfully.");
}

main();
