import json
import os
import logging
import tempfile
from datetime import date, datetime, timezone
from jinja2 import Environment, FileSystemLoader

import config
from ranking import select_headline_papers


def generate_html_from_json(json_file_path: str, template_dir: str, template_name: str, output_dir: str):
    """Reads paper data from a JSON file and generates an HTML page using a Jinja2 template.

    Args:
        json_file_path: Path to the input JSON file.
        template_dir: Directory containing the Jinja2 template.
        template_name: Name of the Jinja2 template file.
        output_dir: Directory where the generated HTML file will be saved.
    """
    with open(json_file_path, 'r', encoding='utf-8') as f:
        papers = json.load(f)

    env = Environment(loader=FileSystemLoader(template_dir))
    template = env.get_template(template_name)

    score_threshold = getattr(config, 'SCORE_THRESHOLD', 7.0)
    max_headline_papers = getattr(config, 'MAX_HEADLINE_PAPERS', None)
    max_headline_per_topic = getattr(config, 'MAX_HEADLINE_PER_TOPIC', None)
    max_headline_other = getattr(config, 'MAX_HEADLINE_OTHER', 2)
    bypass_topic_cap_score = getattr(config, 'BYPASS_TOPIC_CAP_SCORE', 9.0)

    def is_stage1_selected(paper: dict) -> bool:
        if "stage1_selected" in paper:
            return bool(paper.get("stage1_selected"))
        if "selected" in paper:
            return bool(paper.get("selected"))
        # 兼容历史 JSON：缺失字段时默认视为已入选
        return True

    selected_papers = [paper for paper in papers if is_stage1_selected(paper)]
    stage1_rejected_papers = [paper for paper in papers if not is_stage1_selected(paper)]

    display_papers, filtered_papers = select_headline_papers(
        selected_papers,
        score_threshold=score_threshold,
        max_papers=max_headline_papers,
        max_per_topic=max_headline_per_topic,
        max_other=max_headline_other,
        bypass_topic_cap_score=bypass_topic_cap_score,
    )
    logging.info(
        "页面展示统计：一级入选 %s 篇，主栏精选 %s（overall>=%.1f，上限 %s），次栏 %s，一级未入选 %s。",
        len(selected_papers),
        len(display_papers),
        score_threshold,
        max_headline_papers if max_headline_papers else "不限",
        len(filtered_papers),
        len(stage1_rejected_papers),
    )

    # Extract date from filename (assuming format like YYYY-MM-DD.json)
    try:
        filename = os.path.basename(json_file_path)
        date_str = filename.split('.')[0]
        report_date = date.fromisoformat(date_str)
        formatted_date = report_date.strftime("%Y_%m_%d")
        page_title = f"Daily AI & World Model Papers - {report_date.strftime('%B %d, %Y')}"
    except (IndexError, ValueError):
        logging.warning(f"Could not extract date from filename {filename}. Using default.")
        today = date.today()
        report_date = today
        formatted_date = today.strftime("%Y_%m_%d")
        page_title = f"Daily AI & World Model Papers - {today.strftime('%B %d, %Y')}"


    generation_time = datetime.now(timezone.utc)
    html_content = template.render(
        papers=display_papers,
        filtered_papers=filtered_papers,
        stage1_rejected_papers=stage1_rejected_papers,
        title=page_title,
        report_date=report_date,
        generation_time=generation_time,
        score_threshold=score_threshold,
        max_headline_papers=max_headline_papers,
    )

    output_filename = f"{formatted_date}.html"
    output_filepath = os.path.join(output_dir, output_filename)

    os.makedirs(output_dir, exist_ok=True)

    temp_filepath = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w',
            encoding='utf-8',
            dir=output_dir,
            prefix=f".{output_filename}.",
            suffix='.tmp',
            delete=False,
        ) as f:
            temp_filepath = f.name
            f.write(html_content)
        os.replace(temp_filepath, output_filepath)
        logging.info(f"Successfully generated HTML: {output_filepath}")
    finally:
        if temp_filepath and os.path.exists(temp_filepath):
            os.remove(temp_filepath)

# Example usage (for testing purposes):
if __name__ == '__main__':
    # Create dummy data and directories for local testing
    dummy_papers = [
        {
            "title": "Awesome Paper 1 on Image Generation",
            "summary": "This paper introduces a revolutionary technique for generating images...",
            "authors": ["Author A", "Author B"],
            "url": "https://arxiv.org/pdf/2301.00001"
        },
        {
            "title": "Video Generation with Diffusion Models",
            "summary": "Exploring the use of diffusion models for high-fidelity video generation...",
            "authors": ["Author C"],
            "url": "https://arxiv.org/pdf/2301.00002"
        }
    ]
    project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    dummy_json_dir = os.path.join(project_root, 'daily_json')
    dummy_html_dir = os.path.join(project_root, 'daily_html')
    dummy_template_dir = os.path.join(project_root, 'templates')
    dummy_template_name = 'paper_template.html' # Make sure this exists

    os.makedirs(dummy_json_dir, exist_ok=True)
    os.makedirs(dummy_html_dir, exist_ok=True)
    os.makedirs(dummy_template_dir, exist_ok=True)

    # Create a dummy template if it doesn't exist
    dummy_template_path = os.path.join(dummy_template_dir, dummy_template_name)
    if not os.path.exists(dummy_template_path):
        with open(dummy_template_path, 'w') as f:
            f.write("<h1>{{ title }}</h1><ul>{% for paper in papers %}<li><a href=\"{{ paper.url }}\">{{ paper.title }}</a>: {{ paper.summary }}</li>{% endfor %}</ul>")

    today_str = date.today().isoformat()
    dummy_json_filename = f"{today_str}.json"
    dummy_json_filepath = os.path.join(dummy_json_dir, dummy_json_filename)

    with open(dummy_json_filepath, 'w', encoding='utf-8') as f:
        json.dump(dummy_papers, f, indent=4)

    logging.basicConfig(level=logging.INFO) # Add basic config for testing
    logging.info(f"Running example generation...")
    generate_html_from_json(
        json_file_path=dummy_json_filepath,
        template_dir=dummy_template_dir,
        template_name=dummy_template_name,
        output_dir=dummy_html_dir
    )
    logging.info("Example generation finished.")
